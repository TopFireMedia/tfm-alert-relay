import tls from 'node:tls';
import { kvGet, kvMGet, kvSet, kvSMembers, kvConfigured, kvClaim } from '../lib/kv.js';
import { postAlert, hostOf } from '../lib/clickup.js';
import { ignoreReason, hostingCheck } from '../lib/hosts.js';
import { recordWeekly, readWeekly } from '../lib/buckets.js';

// "Down" means we have NOT heard from a site by ANY means — neither its outbound
// heartbeat nor a successful inbound ping — for DOWN_AFTER_MS. A failed ping on
// its own never marks a site down: pinging dozens of sites from a serverless
// function (and from a datacenter IP that WAFs may block) is inherently flaky, so
// the ping is only ever a POSITIVE signal that refreshes freshness. This makes
// false downs essentially impossible while still catching genuinely dead sites.
const DOWN_AFTER_MS = 45 * 60 * 1000;      // no contact (heartbeat or good ping) for this long => down
const FRESH_WRITE_MS = 30 * 60 * 1000;     // on a good ping, only re-write last_seen if older than this
const RECOVER_NOTIFY_MS = 15 * 60 * 1000;  // only alert "recovered" if it was actually down this long
const ALERT_CLAIM_TTL_S = 30 * 60;         // one alert per site per event per 30 min, across overlapping runs
const PING_TIMEOUT_MS = 12000;             // uncached WordPress on a busy VPS can take several seconds
const PING_CONCURRENCY = 6;                // never render more than a handful of sites at once
const PING_IF_QUIET_MS = 25 * 60 * 1000;   // only ping a site whose heartbeat is older than this
const SSL_INTERVAL_MS = 12 * 60 * 60 * 1000; // re-check a site's TLS cert at most every 12h
const SSL_MAX_PER_RUN = 20;                  // cap cert checks per run so the function stays fast
const SSL_ALERT_DAYS = 14;                   // alert once when a cert drops under this
const DIGEST_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000; // weekly fleet-health digest to ClickUp

export default async function handler(req, res) {
  if (!kvConfigured()) return res.status(500).json({ error: 'KV not configured' });
  const hosts = await kvSMembers('sites');
  if (!hosts.length) return res.status(200).json({ ok: true, checked: 0, alerted: [], recovered: [] });

  const now = Date.now();
  const recs = (await kvMGet(hosts.map(h => `site:${h}`))).filter(Boolean);
  const reachables = await pingWhereNeeded(recs, now);

  // SSL: check a bounded number of sites whose cert hasn't been checked in 12h.
  const sslDue = recs.filter(r => !r.ssl_checked || (now - r.ssl_checked) >= SSL_INTERVAL_MS).slice(0, SSL_MAX_PER_RUN);
  const sslResults = new Map();
  await Promise.all(sslDue.map(async (r) => { sslResults.set(r.host, await certDaysLeft(hostOf(r.site_url))); }));

  /*
   * Sites we do not host still report to us - the TFM plugin stays installed
   * after a handover because the build depends on it - but the channel is for
   * sites we can act on. Their events are tallied for the weekly digest instead,
   * under a heading that says we do not host them. Fails safe: an empty host
   * list means "cannot tell", and everything alerts as before.
   */
  const hosting = hostingCheck(await kvGet('on_server_hosts').catch(() => null));
  const announce = async (rec, kind, payload) => {
    if (hosting.isExternal(rec.host)) {
      await recordWeekly('external', kind, rec.site_name || rec.host).catch(() => { /* non-fatal */ });
      return;
    }
    return postAlert(payload);
  };

  const alerted = [], recovered = [], skippedHosts = [];
  await Promise.all(recs.map(async (rec, i) => {
    /*
     * Laptops, WP Engine internal hostnames and tunnels can all register
     * themselves by heartbeating, then alert as "down" the moment they are
     * switched off. They are skipped entirely rather than just silenced, so a
     * stale record cannot consume a ping or an SSL check either.
     */
    const ignored = ignoreReason(rec.host);
    if (ignored) { skippedHosts.push(`${rec.host} (${ignored})`); return; }

    const reachable = reachables[i];
    const lastSeen = rec.last_seen || 0;
    const wasDown = rec.status === 'down';
    const downMs = wasDown && rec.down_since ? now - rec.down_since : 0;

    const sslUpdated = sslResults.has(rec.host);
    if (sslUpdated) {
      rec.ssl_days_left = sslResults.get(rec.host);
      rec.ssl_checked = now;
      const days = rec.ssl_days_left;
      if (typeof days === 'number' && days < SSL_ALERT_DAYS) {
        if (!rec.ssl_alerted) {
          rec.ssl_alerted = true; // once per expiry window
          if (await kvClaim(`claim:ssl:${rec.host}`, 24 * 60 * 60).catch(() => false))
          announce(rec, 'ssl_expiring', {
            title: `🔒 SSL expiring — ${rec.site_name}`,
            description: `**Site:** ${rec.site_name} (${rec.site_url})\nTLS certificate expires in **${days} day(s)**${days < 0 ? ' (ALREADY EXPIRED)' : ''}. Renew it before it lapses.`,
            tags: [rec.host, 'ssl'],
          }).catch(() => { /* non-fatal */ });
        }
      } else if (rec.ssl_alerted) {
        rec.ssl_alerted = false; // cert renewed / healthy again
      }
    }

    if (reachable) {
      if (wasDown || sslUpdated || (now - lastSeen) >= FRESH_WRITE_MS) {
        rec.status = 'up'; rec.down_since = null; rec.ping_fails = 0;
        rec.last_seen = now; rec.last_ping = now;
        await kvSet(`site:${rec.host}`, rec);
      }
      if (wasDown) await recover(rec, recovered, 'a direct check succeeded', downMs, announce);
      return;
    }

    // Ping failed — decide purely on how long since we last heard from it.
    const stale = (now - lastSeen) >= DOWN_AFTER_MS;
    if (wasDown && !stale) {
      rec.status = 'up'; rec.down_since = null; rec.ping_fails = 0;
      await kvSet(`site:${rec.host}`, rec);
      await recover(rec, recovered, 'a heartbeat was received', downMs, announce);
    } else if (!wasDown && stale) {
      rec.status = 'down'; rec.down_since = now;
      await kvSet(`site:${rec.host}`, rec);
      alerted.push(rec.host);
      const quietMin = Math.round((now - lastSeen) / 60000);
      /*
       * Only the invocation that wins this claim posts. Two overlapping monitor
       * passes both read the record as "up and stale" before either writes, so
       * without this they both create a task - four identical "Site Down" tasks
       * in the same minute is what the Site Alerts list actually contains.
       */
      if (!(await kvClaim(`claim:down:${rec.host}`, ALERT_CLAIM_TTL_S).catch(() => true))) return;
      try {
        await announce(rec, 'site_down', {
          title: `🔴 Site Down — ${rec.site_name}`,
          description: `**Site:** ${rec.site_name} (${rec.site_url})\nNo heartbeat and no successful direct check for ~${quietMin} min.\n**Last plugin version:** ${rec.plugin_version}`,
          tags: [rec.host, 'down'],
        });
      } catch (e) { /* non-fatal */ }
    } else if (sslUpdated) {
      await kvSet(`site:${rec.host}`, rec); // no status change, but persist the fresh cert reading
    }
  }));

  const digested = await maybeDigestAndSnapshot(recs, now);
  return res.status(200).json({ ok: true, checked: recs.length - skippedHosts.length, alerted, recovered, skipped: skippedHosts, ssl_checked: sslDue.length, digested });
}

/**
 * AI Gateway balance for the weekly digest.
 *
 * Read from webqc's read-only /api/credits, not /api/credits-check: the latter
 * is the cron's endpoint and sends the low-balance email as a side effect, so
 * merely reading the number through it would email people every week.
 *
 * Returns an empty string on any failure. A digest that reports fleet health is
 * worth sending even when one optional line could not be fetched.
 */
async function balanceLine() {
  const url = process.env.WEBQC_CREDITS_URL;
  const token = process.env.WEBQC_TRIGGER_TOKEN;
  if (!url || !token) return '';
  try {
    const c = new AbortController();
    const t = setTimeout(() => c.abort(), 8000);
    const r = await fetch(url, { headers: { 'x-webqc-token': token }, signal: c.signal });
    clearTimeout(t);
    if (!r.ok) return '';
    const d = await r.json();
    if (typeof d.balance !== 'number') return '';
    return `\nAI Gateway balance: $${d.balance.toFixed(2)}`;
  } catch { return ''; }
}

/**
 * Routine changes recorded over the past week, as a digest section.
 *
 * Reports counts, not events: "14 posts deleted across 3 sites" rather than
 * fourteen lines. Returns an empty string when nothing happened, so a quiet week
 * does not add an empty heading.
 */
const ACTION_LABELS = {
  post_deleted: 'posts deleted',
  core_updated: 'WordPress core updates',
  plugin_activated: 'plugins activated',
  site_down: 'site down notices',
  recovered: 'recoveries',
  ssl_expiring: 'certificates expiring',
};

function labelFor(action) {
  return ACTION_LABELS[action] || String(action).replace(/_/g, ' ');
}

async function quietSummary(now) {
  const { actions, sites, found } = await readWeekly('quiet', 2, now);
  if (!found) return '';
  const lines = Object.entries(actions)
    .sort((a, b) => b[1] - a[1])
    .map(([a, n]) => `- ${n} ${labelFor(a)}`);
  if (!lines.length) return '';
  return `\n\n**Routine changes this week** (logged, not alerted) — across ${Object.keys(sites).length} site(s)\n` + lines.join('\n');
}

/**
 * Events from sites we do not host, as its own clearly labelled digest section.
 *
 * These never reach the channel. Handed-off sites keep the TFM plugin installed
 * because too much of the build depends on it, so they report to us indefinitely;
 * PowerLift was still posting "User Deleted" alerts long after moving to its own
 * host. They are listed per site rather than per action, because the useful
 * question about a site we do not host is "is this still reporting, and should it
 * be?" rather than what happened on it.
 */
async function externalSummary(now) {
  const { actions, sites, found } = await readWeekly('external', 2, now);
  if (!found || !Object.keys(sites).length) return '';
  const bySite = Object.entries(sites)
    .sort((a, b) => b[1] - a[1])
    .map(([site, n]) => `- ${site} — ${n} event(s)`);
  const kinds = Object.entries(actions)
    .sort((a, b) => b[1] - a[1])
    .map(([a, n]) => `${n} ${labelFor(a)}`)
    .join(', ');
  return `\n\n**Sites we do not host** (not alerted — we cannot action these)\n`
    + bySite.join('\n')
    + (kinds ? `\n\n_${kinds}_` : '')
    + `\n\nThese still run the TFM plugin and report to us. Worth reviewing whether that should continue.`;
}

// Aggregate fleet health for the daily snapshot and the weekly digest.
function aggregate(recs, now) {
  const STALE = 45 * 60 * 1000;
  const statusOf = (r) => (r.status === 'down' ? 'down' : ((now - (r.last_seen || 0)) > STALE ? 'stale' : 'up'));
  const versions = recs.map(r => r.plugin_version).filter(Boolean);
  const latest = versions.slice().sort(cmpVer).pop() || '';
  return {
    ts: now,
    total: recs.length,
    up: recs.filter(r => statusOf(r) === 'up').length,
    down: recs.filter(r => statusOf(r) === 'down').length,
    stale: recs.filter(r => statusOf(r) === 'stale').length,
    latest,
    behind: recs.filter(r => r.plugin_version && latest && cmpVer(r.plugin_version, latest) < 0).length,
    ssl_soon: recs.filter(r => typeof r.ssl_days_left === 'number' && r.ssl_days_left < 30).length,
    update_issues: recs.filter(r => r.auto_update === false || r.update_token_set === true).length,
    custom_code: recs.filter(r => r.custom_scripts && (r.custom_scripts.head || r.custom_scripts.footer)).length,
    scf: recs.filter(r => r.scf_active).length,
    index_off: recs.filter(r => r.search_indexing === false).length,
  };
}

// Store one aggregate snapshot per day (for trends) and post a weekly digest to
// ClickUp. Both are gated by a small meta record so they run once per period.
async function maybeDigestAndSnapshot(recs, now) {
  const meta = (await kvGet('monitor_meta')) || {};
  const day = new Date(now).toISOString().slice(0, 10);
  const agg = aggregate(recs, now);
  let changed = false, digested = false;

  if (meta.last_snapshot_day !== day) {
    await kvSet(`snapshot:${day}`, agg);
    meta.last_snapshot_day = day;
    changed = true;
  }

  if (!meta.last_digest || (now - meta.last_digest) >= DIGEST_INTERVAL_MS) {
    /*
     * Routine site changes are recorded by /api/alert rather than posted, so the
     * channel stays for things needing attention soon. They still matter in
     * aggregate, so the digest is where they surface.
     */
    const [quiet, balance, external] = await Promise.all([quietSummary(now), balanceLine(), externalSummary(now)]);
    try {
      await postAlert({
        title: `📊 Fleet weekly digest — ${agg.total} sites`,
        description:
          `**${agg.up} up · ${agg.down} down · ${agg.stale} stale**\n` +
          `Latest plugin: ${agg.latest || '?'} · ${agg.behind} behind latest\n` +
          `SSL &lt; 30 days: ${agg.ssl_soon}\n` +
          `Update issues: ${agg.update_issues}\n` +
          `Custom code to migrate: ${agg.custom_code}\n` +
          `SCF active: ${agg.scf}\n` +
          `Indexing off: ${agg.index_off}` + balance + quiet + external,
        tags: ['digest'],
      });
      digested = true;
    } catch (e) { /* non-fatal; retry next run */ }
    if (digested) { meta.last_digest = now; changed = true; }
  }

  if (changed) await kvSet('monitor_meta', meta);
  return digested;
}

function cmpVer(a, b) {
  const pa = String(a).split('.').map(Number), pb = String(b).split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] || 0, y = pb[i] || 0;
    if (x > y) return 1;
    if (x < y) return -1;
  }
  return 0;
}

async function recover(rec, recovered, why, downMs, announce) {
  recovered.push(rec.host);
  if (downMs < RECOVER_NOTIFY_MS) return; // brief blip / false down being cleared — recover silently
  // Same race as the down path: one claim, one notice.
  if (!(await kvClaim(`claim:recovered:${rec.host}`, ALERT_CLAIM_TTL_S).catch(() => true))) return;
  announce(rec, 'recovered', {
    title: `🟢 Recovered — ${rec.site_name}`,
    description: `**Site:** ${rec.site_name} (${rec.site_url})\nBack up after ~${Math.round(downMs / 60000)} min — ${why}.\n**Plugin:** ${rec.plugin_version}`,
    tags: [rec.host, 'recovered'],
  }).catch(() => { /* non-fatal */ });
}

/*
 * The ping is the second opinion that stops a heartbeat problem being reported as
 * a dead site. It only works if the site answers it.
 *
 * It used to identify itself as "TFM-Monitor/1.0 (+https://topfiremedia.com)",
 * which is the polite thing to do and is exactly what WAFs and security plugins
 * match on. Measured 3 Nov 2026 against the fleet: coconutkennysfranchise.com,
 * ccsguaranteed.com and chopinacademy.com all killed that request in ~0.3s - not
 * a timeout, an active refusal - while answering an ordinary browser in ~0.6s.
 *
 * On those sites the ping could never succeed, so the two-signal check quietly
 * degraded to heartbeat-only and every heartbeat lapse became a false "Site Down".
 * Coconut Kenny's alerted three times in one night that way while serving pages
 * perfectly well.
 *
 * So the ping now looks like a browser. We are checking our own clients' sites
 * for uptime, not crawling strangers, and the alternative is an alert channel
 * that cries wolf.
 */
/*
 * Ping only the sites that need a second opinion, a few at a time.
 *
 * This used to ping every site at once with a 4s timeout. ~80 of them share
 * VPS1, so each run fired ~80 uncached WordPress renders at the same instant,
 * drove the load to ~20 on 12 cores and made each page take 12-20s. Every ping
 * timed out, so for VPS1 the "direct check" never succeeded and "down" rested
 * on heartbeats alone (measured 3 Dec 2026: SFC flapped for a day that way).
 *
 * A site with a fresh heartbeat needs no ping at all; that skips most of the
 * fleet. The rest go through a small pool with a timeout a busy server can meet.
 * Returns null for sites not pinged, which the caller treats like a failed ping:
 * the heartbeat freshness decides.
 */
async function pingWhereNeeded(recs, now) {
  const out = new Array(recs.length).fill(null);
  const due = recs
    .map((r, i) => i)
    .filter(i => !recs[i].last_heartbeat || (now - recs[i].last_heartbeat) >= PING_IF_QUIET_MS || recs[i].status === 'down');
  let next = 0;
  const worker = async () => {
    while (next < due.length) {
      const i = due[next++];
      out[i] = await ping(recs[i].site_url);
    }
  };
  await Promise.all(Array.from({ length: Math.min(PING_CONCURRENCY, due.length) }, worker));
  return out;
}

const PING_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36';

async function ping(url) {
  try {
    const c = new AbortController();
    const t = setTimeout(() => c.abort(), PING_TIMEOUT_MS);
    const r = await fetch(url, {
      method: 'GET',
      redirect: 'follow',
      signal: c.signal,
      headers: {
        'User-Agent': PING_UA,
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
      },
    });
    clearTimeout(t);
    return r.status > 0 && r.status < 500;
  } catch { return false; }
}

// Days until the site's TLS certificate expires (negative = already expired,
// null = couldn't read it). Best-effort; never throws.
function certDaysLeft(host) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    try {
      const socket = tls.connect({ host, port: 443, servername: host, rejectUnauthorized: false }, () => {
        const cert = socket.getPeerCertificate();
        try { socket.end(); } catch { /* ignore */ }
        if (cert && cert.valid_to) {
          finish(Math.round((new Date(cert.valid_to).getTime() - Date.now()) / 86400000));
        } else finish(null);
      });
      socket.setTimeout(5000, () => { try { socket.destroy(); } catch { /* */ } finish(null); });
      socket.on('error', () => finish(null));
    } catch { finish(null); }
  });
}
