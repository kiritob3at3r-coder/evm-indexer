const { Hono } = require('hono');
const sharp = require('sharp');
const { Token, Candle, TokenRisk } = require('../db');
const { CHAIN } = require('../config');
const { getTokenInsights } = require('../utils/insights');

const app = new Hono();

const SITE = 'https://nexus-aio.com';
const W = 1200, H = 630;

// Chart area (leave room for text at top and bottom)
const CX = 60, CY = 120, CW = W - 120, CH = 340;

function fmtUsd(n) {
  if (n == null || n === 0) return '$0';
  if (n >= 1e9) return `$${(n / 1e9).toFixed(2)}B`;
  if (n >= 1e6) return `$${(n / 1e6).toFixed(2)}M`;
  if (n >= 1e3) return `$${(n / 1e3).toFixed(2)}K`;
  if (n >= 1) return `$${n.toFixed(2)}`;
  if (n >= 0.0001) return `$${n.toFixed(6)}`;
  return `$${n.toExponential(2)}`;
}

function fmtPct(n) {
  if (n == null) return '';
  const sign = n >= 0 ? '+' : '';
  return `${sign}${n.toFixed(2)}%`;
}

function esc(s) {
  if (!s) return '';
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#x27;');
}

// Cache chart PNGs for 60 seconds to avoid hammering DB on repeated fetches
const chartCache = new Map();
const CACHE_TTL = 60_000;

function getCached(key) {
  const entry = chartCache.get(key);
  if (entry && Date.now() - entry.ts < CACHE_TTL) return entry.buf;
  return null;
}

function setCache(key, buf) {
  chartCache.set(key, { buf, ts: Date.now() });
  // Evict old entries periodically
  if (chartCache.size > 200) {
    const now = Date.now();
    for (const [k, v] of chartCache) {
      if (now - v.ts > CACHE_TTL) chartCache.delete(k);
    }
  }
}

async function buildChartSvg(address) {
  // Fetch token info + last 6h of 1m candles + insights
  const since = new Date(Date.now() - 6 * 3600_000);
  const [token, candles, risk, insights] = await Promise.all([
    Token.findOne({ chain: CHAIN, address }).lean(),
    Candle.find({ chain: CHAIN, token: address, timeframe: '1m', timestamp: { $gte: since } })
      .sort({ timestamp: 1 }).select('timestamp close volume').lean(),
    TokenRisk.findOne({ chain: CHAIN, token: address }).lean(),
    getTokenInsights(address).catch(() => null),
  ]);

  const symbol = token?.symbol || address.slice(0, 8);
  const name = token?.name || 'Unknown';
  const price = token?.lastPriceUsd || 0;
  const decimals = token?.decimals || 18;
  const totalSupply = token?.totalSupply ? Number(token.totalSupply) / (10 ** decimals) : 0;
  const mcap = price * totalSupply;

  // Compute 24h change from candles
  let pctChange = null;
  if (candles.length >= 2) {
    const first = candles[0].close;
    const last = candles[candles.length - 1].close;
    if (first > 0) pctChange = ((last - first) / first) * 100;
  }

  const isUp = pctChange == null || pctChange >= 0;
  const lineColor = isUp ? '#00e676' : '#ff1744';
  const gradColor = isUp ? '#00e676' : '#ff1744';

  // Build price line from candle closes
  let chartPath = '';
  let areaPath = '';
  let gridLines = '';

  if (candles.length >= 2) {
    const closes = candles.map(c => c.close);
    const minP = Math.min(...closes);
    const maxP = Math.max(...closes);
    const range = maxP - minP || 1;

    const points = closes.map((p, i) => {
      const x = CX + (i / (closes.length - 1)) * CW;
      const y = CY + CH - ((p - minP) / range) * CH;
      return { x, y };
    });

    chartPath = points.map((p, i) => `${i === 0 ? 'M' : 'L'}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');
    // Area fill under the line
    areaPath = chartPath + ` L${points[points.length - 1].x.toFixed(1)},${CY + CH} L${CX},${CY + CH} Z`;

    // Horizontal grid lines (4 lines)
    for (let i = 0; i <= 4; i++) {
      const y = CY + (i / 4) * CH;
      const pVal = maxP - (i / 4) * range;
      gridLines += `<line x1="${CX}" y1="${y}" x2="${CX + CW}" y2="${y}" stroke="#ffffff10" stroke-width="1"/>`;
      gridLines += `<text x="${CX - 8}" y="${y + 4}" text-anchor="end" fill="#666" font-size="11" font-family="monospace">${fmtUsd(pVal)}</text>`;
    }
  }

  // Warning badges
  const badges = [];
  if (risk?.isHoneypot) badges.push({ text: 'HONEYPOT', color: '#ff1744' });
  else if (risk?.isRugged) badges.push({ text: 'RUGGED', color: '#ff9100' });
  if (risk?.sellTax != null && risk.sellTax > 20) badges.push({ text: `${risk.sellTax}% SELL TAX`, color: '#ff6d00' });
  if (risk?.riskScore > 70) badges.push({ text: `RISK ${risk.riskScore}`, color: '#ff5252' });

  let badgeSvg = '';
  let bx = W - 40;
  for (const b of badges.reverse()) {
    const tw = b.text.length * 9 + 16;
    bx -= tw + 8;
    badgeSvg += `<rect x="${bx}" y="24" width="${tw}" height="24" rx="4" fill="${b.color}20" stroke="${b.color}" stroke-width="1"/>`;
    badgeSvg += `<text x="${bx + tw / 2}" y="40" text-anchor="middle" fill="${b.color}" font-size="12" font-weight="bold" font-family="monospace">${b.text}</text>`;
  }

  // Insights overlay (top-left of chart area)
  let overlaySvg = '';
  if (insights) {
    const lp = insights.liquidity;
    const own = insights.ownership;
    const hld = insights.holders;
    const cv = insights.contractVerified;

    const rows = [];

    // LP status
    if (lp) {
      const st = lp.status?.toUpperCase() || 'UNKNOWN';
      let extra = '';
      if (lp.status === 'burned' && lp.burnedPct > 0) extra = ` ${lp.burnedPct}%`;
      else if (lp.status === 'locked' && lp.lockedPct > 0) extra = ` ${lp.lockedPct}%`;
      const col = (lp.status === 'burned' || lp.status === 'locked') ? '#00e676' : lp.status === 'partial' ? '#ffab00' : '#ff1744';
      rows.push({ label: 'LP', value: st + extra, color: col });
    }

    // Contract verified
    if (cv) {
      rows.push({ label: 'Contract', value: cv.verified ? 'VERIFIED' : 'UNVERIFIED', color: cv.verified ? '#00e676' : '#ff1744' });
    }

    // Owner
    if (own) {
      const val = own.ownerStatus === 'renounced' ? 'RENOUNCED' : own.ownerStatus === 'owned' ? 'OWNED' : '—';
      const col = own.ownerStatus === 'renounced' ? '#00e676' : own.ownerStatus === 'owned' ? '#ff1744' : '#666666';
      rows.push({ label: 'Owner', value: val, color: col });
    }

    // Holders
    if (hld && hld.totalHolders != null) {
      rows.push({ label: 'Holders', value: String(hld.totalHolders), color: '#ffffff' });
    }

    // Top 10
    if (hld && hld.top10Pct != null) {
      const col = hld.top10Pct > 50 ? '#ff1744' : hld.top10Pct > 25 ? '#ffab00' : '#00e676';
      rows.push({ label: 'Top 10', value: `${hld.top10Pct}%`, color: col });
    }

    // Dev holding
    if (own && own.devHoldingPct != null) {
      const col = own.devHoldingPct === 0 ? '#00e676' : own.devHoldingPct <= 5 ? '#ffab00' : '#ff1744';
      rows.push({ label: 'Dev', value: `${own.devHoldingPct}%`, color: col });
    }

    if (rows.length > 0) {
      const OX = CX + 8, OY = CY + 8;
      const rowH = 18, padX = 12, padY = 8;
      const boxW = 170, boxH = rows.length * rowH + padY * 2;

      overlaySvg += `<rect x="${OX}" y="${OY}" width="${boxW}" height="${boxH}" rx="6" fill="#000000" fill-opacity="0.6"/>`;
      rows.forEach((r, i) => {
        const y = OY + padY + i * rowH + 13;
        overlaySvg += `<text x="${OX + padX}" y="${y}" fill="#999999" font-size="11" font-family="monospace">${esc(r.label)}</text>`;
        overlaySvg += `<text x="${OX + boxW - padX}" y="${y}" text-anchor="end" fill="${r.color}" font-size="11" font-weight="bold" font-family="monospace">${esc(r.value)}</text>`;
      });
    }
  }

  // Info line
  const infoParts = [fmtUsd(price)];
  if (mcap > 0) infoParts.push(`MC ${fmtUsd(mcap)}`);
  if (pctChange != null) infoParts.push(fmtPct(pctChange));
  const infoText = infoParts.join('  ·  ');

  const svg = `<svg width="${W}" height="${H}" xmlns="http://www.w3.org/2000/svg">
  <defs>
    <linearGradient id="areafill" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="${gradColor}" stop-opacity="0.25"/>
      <stop offset="100%" stop-color="${gradColor}" stop-opacity="0.02"/>
    </linearGradient>
    <linearGradient id="bggrad" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#0a0e17"/>
      <stop offset="100%" stop-color="#0d1117"/>
    </linearGradient>
  </defs>

  <!-- Background -->
  <rect width="${W}" height="${H}" fill="url(#bggrad)"/>
  <rect x="0" y="0" width="${W}" height="${H}" fill="none" stroke="#00dcff20" stroke-width="2" rx="12"/>

  <!-- Header: Symbol + Name -->
  <text x="40" y="52" fill="#ffffff" font-size="32" font-weight="bold" font-family="monospace">${esc(symbol)}</text>
  <text x="${40 + symbol.length * 20 + 16}" y="52" fill="#888888" font-size="22" font-family="sans-serif">${esc(name.length > 30 ? name.slice(0, 30) + '…' : name)}</text>

  <!-- Price + MCap + Change -->
  <text x="40" y="88" fill="${isUp ? '#00e676' : '#ff1744'}" font-size="22" font-family="monospace">${esc(infoText)}</text>

  <!-- Warning badges -->
  ${badgeSvg}

  <!-- Grid -->
  ${gridLines}

  <!-- Chart area fill -->
  ${areaPath ? `<path d="${areaPath}" fill="url(#areafill)"/>` : ''}

  <!-- Chart line -->
  ${chartPath ? `<path d="${chartPath}" fill="none" stroke="${lineColor}" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round"/>` : `<text x="${W / 2}" y="${CY + CH / 2}" text-anchor="middle" fill="#444" font-size="20" font-family="monospace">No chart data</text>`}

  <!-- Insights overlay -->
  ${overlaySvg}

  <!-- Footer -->
  <text x="40" y="${H - 30}" fill="#444444" font-size="14" font-family="monospace">NEXUS · nexus-aio.com · Ethereum</text>
  <text x="${W - 40}" y="${H - 30}" text-anchor="end" fill="#333333" font-size="12" font-family="monospace">${address.slice(0, 6)}...${address.slice(-4)}</text>
</svg>`;

  return { svg, token, price, mcap, pctChange, risk, symbol, name };
}

// GET /og/ethereum/token/:address/chart.png — dynamic chart image
app.get('/ethereum/token/:address/chart.png', async (c) => {
  const address = c.req.param('address').toLowerCase();

  // Check cache
  const cached = getCached(address);
  if (cached) {
    c.header('Content-Type', 'image/png');
    c.header('Cache-Control', 'public, max-age=60');
    return c.body(cached);
  }

  try {
    const { svg } = await buildChartSvg(address);
    const png = await sharp(Buffer.from(svg)).png().toBuffer();
    setCache(address, png);

    c.header('Content-Type', 'image/png');
    c.header('Cache-Control', 'public, max-age=60');
    return c.body(png);
  } catch (e) {
    console.error('[OG] Chart generation error:', e.message);
    return c.text('Error generating chart', 500);
  }
});

// GET /og/ethereum/token/:address — OG meta tags for social previews
app.get('/ethereum/token/:address', async (c) => {
  const address = c.req.param('address').toLowerCase();

  const [token, risk] = await Promise.all([
    Token.findOne({ chain: CHAIN, address }).lean(),
    TokenRisk.findOne({ chain: CHAIN, token: address }).lean(),
  ]);

  const symbol = token?.symbol || address.slice(0, 10);
  const name = token?.name || 'Unknown Token';
  const price = token?.lastPriceUsd || 0;
  const decimals = token?.decimals || 18;
  const totalSupply = token?.totalSupply ? Number(token.totalSupply) / (10 ** decimals) : 0;
  const mcap = price * totalSupply;

  const parts = [];
  parts.push(`Price: ${fmtUsd(price)}`);
  if (mcap > 0) parts.push(`MCap: ${fmtUsd(mcap)}`);
  if (risk?.isHoneypot) parts.push('⚠️ Honeypot');
  else if (risk?.isRugged) parts.push('⚠️ Rugged');
  if (risk?.sellTax != null && risk.sellTax > 5) parts.push(`Sell Tax: ${risk.sellTax}%`);
  if (risk?.buyTax != null && risk.buyTax > 5) parts.push(`Buy Tax: ${risk.buyTax}%`);
  if (risk?.riskScore > 50) parts.push(`Risk: ${risk.riskScore}/100`);

  const title = `${esc(symbol)} — ${esc(name)}`;
  const description = parts.join(' | ');
  const url = `${SITE}/ethereum/token/${address}`;
  const chartUrl = `${SITE}/indexer/og/ethereum/token/${address}/chart.png`;

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>${title} | Nexus</title>
  <meta property="og:type" content="website">
  <meta property="og:site_name" content="Nexus">
  <meta property="og:title" content="${esc(title)}">
  <meta property="og:description" content="${esc(description)}">
  <meta property="og:url" content="${esc(url)}">
  <meta property="og:image" content="${esc(chartUrl)}">
  <meta property="og:image:width" content="${W}">
  <meta property="og:image:height" content="${H}">
  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:title" content="${esc(title)}">
  <meta name="twitter:description" content="${esc(description)}">
  <meta name="twitter:image" content="${esc(chartUrl)}">
  <meta http-equiv="refresh" content="0;url=${esc(url)}">
</head>
<body>
  <p>Redirecting to <a href="${esc(url)}">${esc(title)}</a></p>
</body>
</html>`;

  return c.html(html);
});

module.exports = app;
