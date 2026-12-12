import 'dotenv/config';
import dns from 'node:dns';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import { spawn } from 'node:child_process';
import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import { GoogleGenAI } from '@google/genai';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const isProd = process.env.NODE_ENV === 'production';

const FQDN_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;

function isPrivateOrReservedIp(ipRaw: string): boolean {
  const ip = ipRaw.toLowerCase().trim();
  const kind = net.isIP(ip);
  if (!kind) return true;

  if (kind === 4) {
    const parts = ip.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) return true;
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 0) return true;
    if (a === 192 && b === 168) return true;
    if (a === 198 && (b === 18 || b === 19)) return true;
    if (a >= 224) return true;
    return false;
  }

  if (ip === '::' || ip === '::1') return true;
  if (ip.startsWith('::ffff:')) {
    const v4 = ip.slice(7);
    return isPrivateOrReservedIp(v4);
  }
  if (/^(fc|fd)[0-9a-f]{2}:/i.test(ip)) return true;
  if (/^fe[89ab][0-9a-f]:/i.test(ip)) return true;
  if (ip.startsWith('ff')) return true;
  return false;
}

async function resolvePublicHost(hostname: string): Promise<{ ip: string; family: 4 | 6 } | null> {
  if (!FQDN_RE.test(hostname)) return null;
  if (/\.(local|internal|localhost|arpa|home|lan)$/i.test(hostname)) return null;
  const records = await dns.promises.lookup(hostname, { all: true });
  if (!records.length) return null;
  for (const r of records) {
    if (isPrivateOrReservedIp(r.address)) return null;
  }
  const v4 = records.find((r) => r.family === 4);
  const picked = v4 || records[0];
  return { ip: picked.address, family: picked.family === 6 ? 6 : 4 };
}

function getClient(): GoogleGenAI | null {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return null;
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

interface FlareTurn {
  role: 'user' | 'model';
  text: string;
}

interface FlareSource {
  title: string;
  uri: string;
}

function needsWebSearch(msg: string): boolean {
  const q = msg.toLowerCase();
  if (/^(open|launch|start|run|close|lock|enable|disable|switch|turn on|turn off)\b/.test(q) && !/\b(search|google|look up|find online)\b/.test(q)) {
    return false;
  }
  return /\b(search|google|look up|web|weather|forecast|temperature|rain|snow|news|headline|today|tonight|latest|current|recent|price|stock|btc|bitcoin|eth|score|winner|won|standings|who is|what is|when did|when is|release date|population|capital|president|prime minister|2025|2026|live)\b/i.test(q);
}

async function fetchWithTimeout(url: string, timeoutMs = 4000): Promise<Response> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, {
      signal: ctrl.signal,
      headers: { 'User-Agent': 'sw0rdOS/8.0' },
    });
  } finally {
    clearTimeout(timer);
  }
}

async function fetchFallbackWebContext(query: string): Promise<{ contextText: string; sources: FlareSource[] }> {
  const snippets: string[] = [];
  const sources: FlareSource[] = [];
  const seen = new Set<string>();

  const addSource = (title: string, uri: string) => {
    if (!uri || seen.has(uri) || sources.length >= 5) return;
    seen.add(uri);
    sources.push({ title: title || uri, uri });
  };

  const weatherMatch = query.match(/\b(?:weather|forecast|temp|temperature)\b(?:\s+(?:in|for|at))?\s*([a-z0-9 ,.-]{2,40})?/i);
  if (weatherMatch) {
    const locRaw = (weatherMatch[1] || '').replace(/[?!.]+$/, '').trim();
    const loc = locRaw && !/^(today|now|tonight|tomorrow|currently)$/i.test(locRaw) ? locRaw : '';
    try {
      const wttrRes = await fetchWithTimeout(`https://wttr.in/${encodeURIComponent(loc)}?format=4`, 3500);
      if (wttrRes.ok) {
        const txt = (await wttrRes.text()).trim();
        if (txt && !txt.startsWith('<')) {
          snippets.push(`Live weather (wttr.in): ${txt}`);
          addSource(`wttr.in ${loc || 'local'}`, `https://wttr.in/${encodeURIComponent(loc)}`);
        }
      }
    } catch {}
  }

  try {
    const ddgRes = await fetchWithTimeout(
      `https://api.duckduckgo.com/?q=${encodeURIComponent(query)}&format=json&no_html=1&skip_disambig=1`,
      3000
    );
    if (ddgRes.ok) {
      const ddg = (await ddgRes.json()) as {
        AbstractText?: string;
        AbstractURL?: string;
        Heading?: string;
        Answer?: string;
      };
      if (ddg.Answer) snippets.push(`Instant answer: ${ddg.Answer}`);
      if (ddg.AbstractText) {
        snippets.push(`Summary (${ddg.Heading || 'Reference'}): ${ddg.AbstractText}`);
        if (ddg.AbstractURL) addSource(ddg.Heading || ddg.AbstractURL, ddg.AbstractURL);
      }
    }
  } catch {}

  try {
    const cleanQ = query
      .replace(/\b(search|google|look up|find|tell me about|what is|who is|when did|the|for|on the web)\b/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim() || query;
    const wikiUrl = `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(cleanQ)}&srlimit=3&utf8=1&format=json`;
    const wRes = await fetchWithTimeout(wikiUrl, 3500);
    if (wRes.ok) {
      const wData = (await wRes.json()) as {
        query?: { search?: Array<{ title: string; snippet: string }> };
      };
      const hits = wData?.query?.search ?? [];
      for (const h of hits.slice(0, 3)) {
        const plain = h.snippet.replace(/<[^>]+>/g, '').trim();
        const url = `https://en.wikipedia.org/wiki/${encodeURIComponent(h.title.replace(/ /g, '_'))}`;
        snippets.push(`Wikipedia - ${h.title}: ${plain}`);
        addSource(`Wikipedia: ${h.title}`, url);
      }
    }
  } catch {}

  return {
    contextText: snippets.join('\n'),
    sources,
  };
}

function formatApiError(err: unknown): { status: number; message: string } {
  const raw = err instanceof Error ? err.message : String(err || 'Request failed');
  const status = typeof (err as { status?: number })?.status === 'number' ? (err as { status: number }).status : 500;
  let cleanMsg = raw;

  try {
    const parsed = JSON.parse(raw) as { error?: { message?: string; code?: number; status?: string } };
    if (parsed?.error?.message) cleanMsg = parsed.error.message;
  } catch {}

  if (status === 429 || /RESOURCE_EXHAUSTED|quota/i.test(cleanMsg)) {
    return {
      status: 429,
      message: 'API quota reached for this request. Check billing/quota in Settings > Secrets or retry shortly.',
    };
  }
  if (status === 401 || status === 403 || /API_KEY_INVALID|PERMISSION_DENIED/i.test(cleanMsg)) {
    return {
      status,
      message: 'Gemini API key is invalid or unauthorized. Check Settings > Secrets.',
    };
  }
  return {
    status: status >= 400 && status < 600 ? status : 500,
    message: cleanMsg.slice(0, 220),
  };
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '1mb' }));

  app.post('/api/flare', async (req, res) => {
    const ai = getClient();
    if (!ai) {
      res.status(503).json({
        error: 'Gemini API key is not configured. Check Settings > Secrets.',
      });
      return;
    }

    const rawMessage = typeof req.body?.message === 'string' ? req.body.message.trim() : '';
    if (!rawMessage) {
      res.status(400).json({ error: 'Empty query.' });
      return;
    }

    const rawHistory = Array.isArray(req.body?.history) ? (req.body.history as FlareTurn[]) : [];
    const safeHistory = rawHistory
      .filter((t) => t && (t.role === 'user' || t.role === 'model') && typeof t.text === 'string' && t.text.trim())
      .slice(-8)
      .map((t) => ({
        role: t.role,
        parts: [{ text: t.text.slice(0, 2000) }],
      }));

    const localTime = typeof req.body?.osContext?.time === 'string' ? req.body.osContext.time : new Date().toLocaleString();
    const openApps = Array.isArray(req.body?.osContext?.openApps)
      ? req.body.osContext.openApps.filter((a: unknown) => typeof a === 'string').slice(0, 10).join(', ')
      : '';

    const systemInstruction =
      'You are Flare, the built-in system assistant inside sw0rdOS. ' +
      'Answer directly and plainly in 1-3 short sentences with zero filler, zero emojis, and no markdown formatting. ' +
      'If the user asks to open an app or change a system setting, append ONE command tag at the very end from this exact list: ' +
      '[CMD:open:term], [CMD:open:files], [CMD:open:uxic], [CMD:open:vscode], [CMD:open:firefox], [CMD:open:minecraft], [CMD:open:rustudio], [CMD:open:roblox], [CMD:open:settings], [CMD:open:cava], [CMD:open:life], [CMD:open:pipes], [CMD:open:matrix], ' +
      '[CMD:mutilarp], [CMD:endmuti], [CMD:lock], [CMD:theme:dark], [CMD:theme:light], [CMD:trans:on], [CMD:trans:off]. ' +
      'Only emit a [CMD:...] tag when clearly requested. ' +
      `Local time: ${localTime}.` +
      (openApps ? ` Open windows: ${openApps}.` : '');

    const wantSearch = needsWebSearch(rawMessage);
    let fallbackSources: FlareSource[] = [];

    try {
      let response;
      if (wantSearch) {
        try {
          response = await ai.models.generateContent({
            model: 'gemini-4-hydrogen',
            contents: [
              ...safeHistory,
              { role: 'user', parts: [{ text: rawMessage.slice(0, 2000) }] },
            ],
            config: {
              systemInstruction,
              tools: [{ googleSearch: {} }],
            },
          });
        } catch (searchErr: unknown) {
          const errMsg = searchErr instanceof Error ? searchErr.message : String(searchErr);
          const errStatus = (searchErr as { status?: number })?.status;
          if (errStatus === 429 || /RESOURCE_EXHAUSTED|quota/i.test(errMsg)) {
            const webCtx = await fetchFallbackWebContext(rawMessage);
            fallbackSources = webCtx.sources;
            const augmentedPrompt = webCtx.contextText
              ? `${rawMessage.slice(0, 1600)}\n\n[Live web results]\n${webCtx.contextText}`
              : rawMessage.slice(0, 2000);
            response = await ai.models.generateContent({
              model: 'gemini-4-hydrogen',
              contents: [
                ...safeHistory,
                { role: 'user', parts: [{ text: augmentedPrompt }] },
              ],
              config: { systemInstruction },
            });
          } else {
            throw searchErr;
          }
        }
      } else {
        response = await ai.models.generateContent({
          model: 'gemini-4-hydrogen',
          contents: [
            ...safeHistory,
            { role: 'user', parts: [{ text: rawMessage.slice(0, 2000) }] },
          ],
          config: { systemInstruction },
        });
      }

      const reply = (response.text ?? '').trim() || 'No output.';
      const grounding = response.candidates?.[0]?.groundingMetadata;
      const rawChunks = grounding?.groundingChunks ?? [];
      const seen = new Set<string>();
      const sources: FlareSource[] = [...fallbackSources];
      for (const s of sources) seen.add(s.uri);

      for (const chunk of rawChunks) {
        const web = chunk?.web;
        if (web?.uri && !seen.has(web.uri)) {
          seen.add(web.uri);
          sources.push({
            title: web.title || web.uri,
            uri: web.uri,
          });
          if (sources.length >= 5) break;
        }
      }

      res.json({ reply, sources });
    } catch (err: unknown) {
      const formatted = formatApiError(err);
      res.status(formatted.status).json({ error: formatted.message });
    }
  });

  app.post('/api/uxic/dns', async (req, res) => {
    const rawDomain = typeof req.body?.domain === 'string' ? req.body.domain.trim().toLowerCase() : '';
    const domain = rawDomain.replace(/^https?:\/\//, '').split('/')[0].split(':')[0];
    if (!FQDN_RE.test(domain) || /\.(local|internal|localhost|arpa|home|lan)$/i.test(domain)) {
      res.status(400).json({ error: 'Provide a valid public domain name (e.g. example.com).' });
      return;
    }

    const [a4, a6, mx, txt, ns, cname] = await Promise.allSettled([
      dns.promises.resolve4(domain),
      dns.promises.resolve6(domain),
      dns.promises.resolveMx(domain),
      dns.promises.resolveTxt(domain),
      dns.promises.resolveNs(domain),
      dns.promises.resolveCname(domain),
    ]);

    res.json({
      domain,
      A: a4.status === 'fulfilled' ? a4.value : [],
      AAAA: a6.status === 'fulfilled' ? a6.value : [],
      MX: mx.status === 'fulfilled' ? mx.value.sort((x, y) => x.priority - y.priority) : [],
      TXT: txt.status === 'fulfilled' ? txt.value.map((parts) => parts.join('')) : [],
      NS: ns.status === 'fulfilled' ? ns.value : [],
      CNAME: cname.status === 'fulfilled' ? cname.value : [],
    });
  });

  app.post('/api/uxic/http', async (req, res) => {
    let rawUrl = typeof req.body?.url === 'string' ? req.body.url.trim() : '';
    if (!rawUrl) {
      res.status(400).json({ error: 'Provide a public HTTP or HTTPS URL.' });
      return;
    }
    if (!/^https?:\/\//i.test(rawUrl)) rawUrl = `https://${rawUrl}`;

    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      res.status(400).json({ error: 'Invalid URL format.' });
      return;
    }

    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username || parsed.password) {
      res.status(400).json({ error: 'Only public http:// or https:// URLs without credentials are allowed.' });
      return;
    }

    let resolved: { ip: string; family: 4 | 6 } | null = null;
    try {
      resolved = await resolvePublicHost(parsed.hostname);
    } catch {
      resolved = null;
    }
    if (!resolved) {
      res.status(400).json({ error: 'Target must resolve to a valid public hostname.' });
      return;
    }

    const port = parsed.port ? Number(parsed.port) : (parsed.protocol === 'https:' ? 443 : 80);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      res.status(400).json({ error: 'Invalid port.' });
      return;
    }

    const started = Date.now();
    const client = parsed.protocol === 'https:' ? https : http;

    try {
      const result = await new Promise<{
        statusCode: number;
        statusMessage: string;
        headers: Record<string, string>;
        ip: string;
        ms: number;
      }>((resolve, reject) => {
        const request = client.request(
          {
            hostname: parsed.hostname,
            port,
            path: `${parsed.pathname || '/'}${parsed.search || ''}`,
            method: 'HEAD',
            timeout: 4500,
            servername: parsed.protocol === 'https:' ? parsed.hostname : undefined,
            headers: {
              'User-Agent': 'uxic-httpcheck/1.0',
              Accept: '*/*',
            },
            lookup: (_host, _opts, cb) => cb(null, resolved!.ip, resolved!.family),
          },
          (response) => {
            response.resume();
            const hdrs: Record<string, string> = {};
            const keep = [
              'server',
              'location',
              'strict-transport-security',
              'content-security-policy',
              'x-frame-options',
              'x-content-type-options',
              'referrer-policy',
              'permissions-policy',
              'content-type',
            ];
            for (const key of keep) {
              const v = response.headers[key];
              if (typeof v === 'string') hdrs[key] = v;
              else if (Array.isArray(v) && v.length) hdrs[key] = v.join('; ');
            }
            resolve({
              statusCode: response.statusCode || 0,
              statusMessage: response.statusMessage || '',
              headers: hdrs,
              ip: resolved!.ip,
              ms: Date.now() - started,
            });
          }
        );
        request.on('timeout', () => {
          request.destroy(new Error('Request timed out'));
        });
        request.on('error', reject);
        request.end();
      });

      res.json({
        url: parsed.href,
        protocol: parsed.protocol.replace(':', ''),
        ...result,
      });
    } catch (err: unknown) {
      res.status(502).json({
        error: err instanceof Error ? err.message : 'Unable to reach target host.',
      });
    }
  });

  app.post('/api/uxic/ports', async (req, res) => {
    const rawHost = typeof req.body?.host === 'string' ? req.body.host.trim().toLowerCase() : '';
    const host = rawHost.replace(/^https?:\/\//, '').split('/')[0].split(':')[0];

    let resolved: { ip: string; family: 4 | 6 } | null = null;
    try {
      resolved = await resolvePublicHost(host);
    } catch {
      resolved = null;
    }
    if (!resolved) {
      res.status(400).json({ error: 'Provide a valid public hostname (e.g. scanme.nmap.org).' });
      return;
    }

    const defaultPorts = [21, 22, 25, 53, 80, 110, 143, 443, 465, 587, 993, 995, 3306, 5432, 8080, 8443];
    let ports = defaultPorts;
    if (Array.isArray(req.body?.ports) && req.body.ports.length) {
      const cleaned = Array.from(
        new Set(
          req.body.ports
            .map((p: unknown) => Number(p))
            .filter((p: number) => Number.isInteger(p) && p >= 1 && p <= 65535)
        )
      ).slice(0, 16) as number[];
      if (!cleaned.length) {
        res.status(400).json({ error: 'No valid ports provided (1-65535).' });
        return;
      }
      ports = cleaned;
    }

    const probePort = (port: number) =>
      new Promise<{ port: number; state: 'open' | 'closed' | 'filtered'; ms: number }>((resolve) => {
        const start = Date.now();
        const sock = new net.Socket();
        let done = false;
        const finish = (state: 'open' | 'closed' | 'filtered') => {
          if (done) return;
          done = true;
          sock.destroy();
          resolve({ port, state, ms: Date.now() - start });
        };
        sock.setTimeout(850);
        sock.once('connect', () => finish('open'));
        sock.once('timeout', () => finish('filtered'));
        sock.once('error', (err: NodeJS.ErrnoException) => {
          if (err && err.code === 'ECONNREFUSED') finish('closed');
          else finish('filtered');
        });
        sock.connect({ host: resolved!.ip, port, family: resolved!.family });
      });

    const results = await Promise.all(ports.map((p) => probePort(p)));
    res.json({ host, ip: resolved.ip, results });
  });

  let rdapBootstrapCache: { fetchedAt: number; tldMap: Map<string, string> } | null = null;

  async function getRdapBaseForDomain(domain: string): Promise<string | null> {
    const now = Date.now();
    if (!rdapBootstrapCache || now - rdapBootstrapCache.fetchedAt > 86400000) {
      try {
        const res = await fetchWithTimeout('https://data.iana.org/rdap/dns.json', 4000);
        if (res.ok) {
          const j = (await res.json()) as { services?: Array<[string[], string[]]> };
          const map = new Map<string, string>();
          for (const [tlds, urls] of j.services || []) {
            const httpsUrl = (urls || []).find((u) => typeof u === 'string' && u.startsWith('https://'));
            if (!httpsUrl) continue;
            const normalized = httpsUrl.endsWith('/') ? httpsUrl : `${httpsUrl}/`;
            for (const tld of tlds || []) {
              if (typeof tld === 'string') map.set(tld.toLowerCase(), normalized);
            }
          }
          if (map.size > 0) {
            rdapBootstrapCache = { fetchedAt: now, tldMap: map };
          }
        }
      } catch {}
    }
    const labels = domain.split('.');
    const tld = labels[labels.length - 1]?.toLowerCase() || '';
    return rdapBootstrapCache?.tldMap.get(tld) || null;
  }

  app.post('/api/uxic/rdap', async (req, res) => {
    const rawDomain = typeof req.body?.domain === 'string' ? req.body.domain.trim().toLowerCase() : '';
    const domain = rawDomain.replace(/^https?:\/\//, '').split('/')[0].split(':')[0];
    if (!FQDN_RE.test(domain) || /\.(local|internal|localhost|arpa|home|lan)$/i.test(domain)) {
      res.status(400).json({ error: 'Provide a valid public domain name.' });
      return;
    }
    try {
      const base = await getRdapBaseForDomain(domain);
      const candidates = base
        ? [`${base}domain/${encodeURIComponent(domain)}`, `https://rdap.org/domain/${encodeURIComponent(domain)}`]
        : [`https://rdap.org/domain/${encodeURIComponent(domain)}`];

      let r: Response | null = null;
      for (const targetUrl of candidates) {
        try {
          const attempt = await fetchWithTimeout(targetUrl, 4500);
          if (attempt.ok) {
            r = attempt;
            break;
          }
          if (!r) r = attempt;
        } catch {}
      }

      if (!r || !r.ok) {
        const status = r ? r.status : 502;
        res.status(status).json({ error: `RDAP lookup failed (${status}).` });
        return;
      }
      const data = (await r.json()) as {
        ldhName?: string;
        handle?: string;
        status?: string[];
        events?: Array<{ eventAction?: string; eventDate?: string }>;
        nameservers?: Array<{ ldhName?: string }>;
        entities?: Array<{ roles?: string[]; vcardArray?: [string, Array<[string, Record<string, unknown>, string, unknown]>] }>;
      };
      let registrar = '';
      for (const ent of data.entities || []) {
        if (ent.roles?.includes('registrar') && Array.isArray(ent.vcardArray?.[1])) {
          const fnEntry = ent.vcardArray[1].find((item) => item[0] === 'fn');
          if (fnEntry && typeof fnEntry[3] === 'string') {
            registrar = fnEntry[3];
            break;
          }
        }
      }
      res.json({
        domain: data.ldhName || domain,
        handle: data.handle || '',
        registrar,
        status: (data.status || []).slice(0, 6),
        events: (data.events || []).slice(0, 6),
        nameservers: (data.nameservers || []).map((n) => n.ldhName).filter(Boolean).slice(0, 6),
      });
    } catch (err: unknown) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'RDAP lookup failed.' });
    }
  });

  function runSandboxedProcess(
    cmd: string,
    args: string[],
    cwd: string,
    stdinData: string,
    timeoutMs = 4500
  ): Promise<{ stdout: string; stderr: string; exitCode: number | null; timedOut: boolean }> {
    return new Promise((resolve) => {
      const child = spawn(cmd, args, {
        cwd,
        shell: false,
        env: {
          PATH: '/usr/local/bin:/usr/bin:/bin',
          HOME: cwd,
          TMPDIR: cwd,
          LANG: 'C.UTF-8',
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      const MAX_BYTES = 65536;
      let stdout = '';
      let stderr = '';
      let timedOut = false;
      let settled = false;

      const timer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill('SIGKILL');
        } catch {}
      }, timeoutMs);

      child.stdout.on('data', (chunk: Buffer) => {
        if (stdout.length < MAX_BYTES) {
          stdout += chunk.toString('utf8').slice(0, MAX_BYTES - stdout.length);
        }
      });

      child.stderr.on('data', (chunk: Buffer) => {
        if (stderr.length < MAX_BYTES) {
          stderr += chunk.toString('utf8').slice(0, MAX_BYTES - stderr.length);
        }
      });

      child.on('error', (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ stdout, stderr: err.message, exitCode: 1, timedOut: false });
      });

      child.on('close', (code: number | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ stdout, stderr, exitCode: code, timedOut });
      });

      if (stdinData) {
        child.stdin.write(stdinData.slice(0, 16384));
      }
      child.stdin.end();
    });
  }

  app.post('/api/ide/run', async (req, res) => {
    const lang = typeof req.body?.language === 'string' ? req.body.language.trim().toLowerCase() : '';
    const code = typeof req.body?.code === 'string' ? req.body.code : '';
    const stdin = typeof req.body?.stdin === 'string' ? req.body.stdin : '';

    const allowed = new Set(['python', 'javascript', 'typescript', 'c', 'cpp', 'bash', 'sql', 'perl']);
    if (!allowed.has(lang)) {
      res.status(400).json({ error: `Unsupported runtime: ${lang || 'none'}` });
      return;
    }
    if (!code.trim()) {
      res.status(400).json({ error: 'Editor is empty.' });
      return;
    }
    if (Buffer.byteLength(code, 'utf8') > 100000) {
      res.status(400).json({ error: 'Source file exceeds 100 KB limit.' });
      return;
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sw0rd-ide-'));
    try {
      fs.chmodSync(tmpDir, 0o700);
      const started = Date.now();
      let result: { stdout: string; stderr: string; exitCode: number | null; timedOut: boolean };

      if (lang === 'python') {
        const file = path.join(tmpDir, 'main.py');
        fs.writeFileSync(file, code, 'utf8');
        result = await runSandboxedProcess('python3', ['-I', '-B', file], tmpDir, stdin);
      } else if (lang === 'javascript') {
        const file = path.join(tmpDir, 'main.mjs');
        fs.writeFileSync(file, code, 'utf8');
        result = await runSandboxedProcess('node', [file], tmpDir, stdin);
      } else if (lang === 'typescript') {
        const file = path.join(tmpDir, 'main.ts');
        fs.writeFileSync(file, code, 'utf8');
        result = await runSandboxedProcess('node', ['--experimental-strip-types', '--no-warnings', file], tmpDir, stdin);
      } else if (lang === 'c') {
        const src = path.join(tmpDir, 'main.c');
        const bin = path.join(tmpDir, 'main');
        fs.writeFileSync(src, code, 'utf8');
        const compile = await runSandboxedProcess('gcc', ['-O2', '-Wall', src, '-o', bin, '-lm'], tmpDir, '', 6000);
        if (compile.exitCode !== 0) {
          res.json({
            stdout: compile.stdout,
            stderr: compile.stderr || 'Compilation failed.',
            exitCode: compile.exitCode,
            timedOut: compile.timedOut,
            ms: Date.now() - started,
            stage: 'compile',
          });
          return;
        }
        result = await runSandboxedProcess(bin, [], tmpDir, stdin);
      } else if (lang === 'cpp') {
        const src = path.join(tmpDir, 'main.cpp');
        const bin = path.join(tmpDir, 'main');
        fs.writeFileSync(src, code, 'utf8');
        const compile = await runSandboxedProcess('g++', ['-std=c++17', '-O2', '-Wall', src, '-o', bin], tmpDir, '', 6000);
        if (compile.exitCode !== 0) {
          res.json({
            stdout: compile.stdout,
            stderr: compile.stderr || 'Compilation failed.',
            exitCode: compile.exitCode,
            timedOut: compile.timedOut,
            ms: Date.now() - started,
            stage: 'compile',
          });
          return;
        }
        result = await runSandboxedProcess(bin, [], tmpDir, stdin);
      } else if (lang === 'bash') {
        const file = path.join(tmpDir, 'script.sh');
        fs.writeFileSync(file, code, 'utf8');
        result = await runSandboxedProcess('bash', [file], tmpDir, stdin);
      } else if (lang === 'perl') {
        const file = path.join(tmpDir, 'script.pl');
        fs.writeFileSync(file, code, 'utf8');
        result = await runSandboxedProcess('perl', [file], tmpDir, stdin);
      } else {
        const sqlFile = path.join(tmpDir, 'query.sql');
        const runnerFile = path.join(tmpDir, 'run_sql.py');
        fs.writeFileSync(sqlFile, code, 'utf8');
        const pyRunner = [
          'import sqlite3, sys',
          'sql = open(sys.argv[1], "r", encoding="utf-8").read()',
          'conn = sqlite3.connect(":memory:")',
          'cur = conn.cursor()',
          'stmts, buf = [], []',
          'in_sq = in_dq = in_lc = in_bc = False',
          'i, n = 0, len(sql)',
          'while i < n:',
          '  ch = sql[i]',
          '  nxt = sql[i + 1] if i + 1 < n else ""',
          '  if in_lc:',
          '    buf.append(ch)',
          '    if ch == "\\n": in_lc = False',
          '  elif in_bc:',
          '    buf.append(ch)',
          '    if ch == "*" and nxt == "/":',
          '      buf.append(nxt); i += 1; in_bc = False',
          '  elif in_sq:',
          '    buf.append(ch)',
          '    if ch == "\'" and nxt == "\'":',
          '      buf.append(nxt); i += 1',
          '    elif ch == "\'": in_sq = False',
          '  elif in_dq:',
          '    buf.append(ch)',
          '    if ch == "\\"" and nxt == "\\"":',
          '      buf.append(nxt); i += 1',
          '    elif ch == "\\"": in_dq = False',
          '  else:',
          '    if ch == "-" and nxt == "-":',
          '      buf.append(ch); buf.append(nxt); i += 1; in_lc = True',
          '    elif ch == "/" and nxt == "*":',
          '      buf.append(ch); buf.append(nxt); i += 1; in_bc = True',
          '    elif ch == "\'":',
          '      buf.append(ch); in_sq = True',
          '    elif ch == "\\"":',
          '      buf.append(ch); in_dq = True',
          '    elif ch == ";":',
          '      s = "".join(buf).strip()',
          '      if s: stmts.append(s)',
          '      buf = []',
          '    else:',
          '      buf.append(ch)',
          '  i += 1',
          'tail = "".join(buf).strip()',
          'if tail: stmts.append(tail)',
          'outputs = []',
          'for stmt in stmts:',
          '  cur.execute(stmt)',
          '  if cur.description:',
          '    cols = [d[0] for d in cur.description]',
          '    rows = cur.fetchall()',
          '    widths = [len(str(c)) for c in cols]',
          '    str_rows = []',
          '    for r in rows:',
          '      sr = [("NULL" if v is None else str(v)) for v in r]',
          '      str_rows.append(sr)',
          '      for idx, v in enumerate(sr):',
          '        if len(v) > widths[idx]: widths[idx] = min(48, len(v))',
          '    hdr = " | ".join(str(c).ljust(widths[idx]) for idx, c in enumerate(cols))',
          '    sep = "-+-".join("-" * w for w in widths)',
          '    lines = [hdr, sep]',
          '    for sr in str_rows:',
          '      lines.append(" | ".join(sr[idx][:48].ljust(widths[idx]) for idx in range(len(cols))))',
          '    lines.append(f"({len(rows)} row" + ("" if len(rows) == 1 else "s") + ")")',
          '    outputs.append("\\n".join(lines))',
          'conn.commit()',
          'print("\\n\\n".join(outputs) if outputs else "Query OK.")',
        ].join('\n');
        fs.writeFileSync(runnerFile, pyRunner, 'utf8');
        result = await runSandboxedProcess('python3', ['-I', '-B', runnerFile, sqlFile], tmpDir, '');
      }

      res.json({
        ...result,
        ms: Date.now() - started,
        stage: 'run',
      });
    } finally {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {}
    }
  });

  function escHtmlAttr(s: string): string {
    return s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  async function fetchPublicPage(
    startUrl: string,
    maxRedirects = 4,
    maxBytes = 2500000
  ): Promise<{ finalUrl: string; statusCode: number; contentType: number extends never ? never : string; body: Buffer }> {
    let currentUrl = startUrl;
    for (let hop = 0; hop <= maxRedirects; hop++) {
      let parsed: URL;
      try {
        parsed = new URL(currentUrl);
      } catch {
        throw new Error('Invalid URL format.');
      }
      if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username || parsed.password) {
        throw new Error('Only public http:// and https:// URLs without credentials are allowed.');
      }

      const host = parsed.hostname;
      let resolved: { ip: string; family: 4 | 6 } | null = null;
      if (net.isIP(host)) {
        if (!isPrivateOrReservedIp(host)) {
          resolved = { ip: host, family: net.isIP(host) === 6 ? 6 : 4 };
        }
      } else {
        resolved = await resolvePublicHost(host);
      }
      if (!resolved) {
        throw new Error('Target must resolve to a valid public address.');
      }

      const port = parsed.port ? Number(parsed.port) : parsed.protocol === 'https:' ? 443 : 80;
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error('Invalid port.');
      }

      const client = parsed.protocol === 'https:' ? https : http;
      const resp = await new Promise<{
        statusCode: number;
        headers: http.IncomingHttpHeaders;
        body: Buffer;
      }>((resolve, reject) => {
        const reqOut = client.request(
          {
            hostname: host,
            port,
            path: `${parsed.pathname || '/'}${parsed.search || ''}`,
            method: 'GET',
            timeout: 7000,
            servername: parsed.protocol === 'https:' ? host : undefined,
            headers: {
              'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64; rv:128.0) Gecko/20100101 Firefox/128.0',
              Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
              'Accept-Language': 'en-US,en;q=0.9',
              'Accept-Encoding': 'identity',
            },
            lookup: (_h, _opts, cb) => cb(null, resolved!.ip, resolved!.family),
          },
          (incoming) => {
            const chunks: Buffer[] = [];
            let total = 0;
            const MAX = maxBytes;
            incoming.on('data', (chunk: Buffer) => {
              total += chunk.length;
              if (total <= MAX) chunks.push(chunk);
              else incoming.destroy();
            });
            incoming.on('end', () => {
              resolve({
                statusCode: incoming.statusCode || 200,
                headers: incoming.headers,
                body: Buffer.concat(chunks),
              });
            });
            incoming.on('error', reject);
          }
        );
        reqOut.on('timeout', () => reqOut.destroy(new Error('Request timed out')));
        reqOut.on('error', reject);
        reqOut.end();
      });

      const loc = resp.headers.location;
      if (resp.statusCode >= 300 && resp.statusCode < 400 && typeof loc === 'string' && loc) {
        currentUrl = new URL(loc, parsed.href).href;
        continue;
      }

      const ct = typeof resp.headers['content-type'] === 'string' ? resp.headers['content-type'] : 'text/html; charset=utf-8';
      return {
        finalUrl: parsed.href,
        statusCode: resp.statusCode,
        contentType: ct,
        body: resp.body,
      };
    }
    throw new Error('Too many redirects.');
  }

  app.get('/api/browser/fetch', async (req, res) => {
    let rawUrl = typeof req.query?.url === 'string' ? req.query.url.trim() : '';
    if (!rawUrl) {
      res.status(400).send('Missing url parameter.');
      return;
    }
    if (!/^https?:\/\//i.test(rawUrl)) rawUrl = `https://${rawUrl}`;

    try {
      const page = await fetchPublicPage(rawUrl);
      const lowerCt = page.contentType.toLowerCase();

      if (lowerCt.includes('text/html') || lowerCt.includes('application/xhtml+xml')) {
        let html = page.body.toString('utf8');
        html = html.replace(/<meta[^>]+http-equiv=["']?content-security-policy["']?[^>]*>/gi, '');
        html = html.replace(/<base[^>]*>/gi, '');
        const safeBase = escHtmlAttr(page.finalUrl);
        const safeJsUrl = JSON.stringify(page.finalUrl).replace(/</g, '\\u003c');
        const navHook =
          `<base href="${safeBase}" target="_self">` +
          `<script>(function(){` +
          `document.addEventListener('click',function(e){` +
          `var a=e.target&&e.target.closest?e.target.closest('a[href]'):null;` +
          `if(!a)return;` +
          `var raw=a.getAttribute('href')||'';` +
          `if(!raw||raw.charAt(0)==='#')return;` +
          `try{var u=new URL(raw,${safeJsUrl});` +
          `if(u.protocol==='http:'||u.protocol==='https:'){` +
          `e.preventDefault();` +
          `window.parent.postMessage({type:'ff-nav',url:u.href},'*');` +
          `}}catch(err){}` +
          `},true);` +
          `document.addEventListener('submit',function(e){` +
          `var f=e.target;` +
          `if(!f||!f.tagName)return;` +
          `var m=(f.getAttribute('method')||'get').toLowerCase();` +
          `if(m!=='get')return;` +
          `try{` +
          `var act=f.getAttribute('action')||${safeJsUrl};` +
          `var u=new URL(act,${safeJsUrl});` +
          `var fd=new FormData(f);` +
          `fd.forEach(function(v,k){if(typeof v==='string')u.searchParams.set(k,v);});` +
          `if(u.protocol==='http:'||u.protocol==='https:'){` +
          `e.preventDefault();` +
          `window.parent.postMessage({type:'ff-nav',url:u.href},'*');` +
          `}}catch(err){}` +
          `},true);` +
          `window.parent.postMessage({type:'ff-loaded',url:${safeJsUrl},title:document.title||''},'*');` +
          `window.addEventListener('DOMContentLoaded',function(){` +
          `window.parent.postMessage({type:'ff-loaded',url:${safeJsUrl},title:document.title||''},'*');` +
          `});` +
          `})();</script>`;

        if (/<head[^>]*>/i.test(html)) {
          html = html.replace(/<head[^>]*>/i, (m) => `${m}${navHook}`);
        } else {
          html = `${navHook}${html}`;
        }

        res.status(page.statusCode >= 400 ? page.statusCode : 200);
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.send(html);
        return;
      }

      if (lowerCt.startsWith('text/') || lowerCt.includes('json') || lowerCt.includes('xml') || lowerCt.startsWith('image/')) {
        res.status(200);
        res.setHeader('Content-Type', page.contentType);
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.send(page.body);
        return;
      }

      res.status(415).send('Unsupported content type for browser preview.');
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Could not load page.';
      res.status(502).setHeader('Content-Type', 'text/html; charset=utf-8').send(
        `<!DOCTYPE html><html><body style="background:#1c1b22;color:#e4e4e7;font-family:sans-serif;padding:40px 28px;max-width:560px;margin:0 auto">` +
          `<h2 style="margin:0 0 8px;font-size:18px;font-weight:600">Unable to connect</h2>` +
          `<p style="color:#a1a1aa;font-size:13px;line-height:1.5">${escHtmlAttr(msg)}</p>` +
          `</body></html>`
      );
    }
  });

  const baremuxDist = path.resolve(__dirname, 'node_modules/@mercuryworkshop/bare-mux/dist');
  const scramjetDist = path.resolve(__dirname, 'node_modules/@mercuryworkshop/scramjet/dist');
  const epoxyDist = path.resolve(__dirname, 'node_modules/@mercuryworkshop/epoxy-transport/dist');
  app.use('/baremux', express.static(baremuxDist));
  app.use('/scram', express.static(scramjetDist));
  app.use('/epoxy', express.static(epoxyDist));
  app.get('/:wasmName.wasm', (req, res, next) => {
    const fileName = `${path.basename(req.params.wasmName)}.wasm`;
    const candidate = path.join(scramjetDist, fileName);
    if (fs.existsSync(candidate)) {
      res.type('application/wasm').sendFile(candidate);
      return;
    }
    next();
  });

  app.use('/scramjet', async (req, res) => {
    const rawTail = req.originalUrl.startsWith('/scramjet/')
      ? req.originalUrl.slice('/scramjet/'.length)
      : '';
    if (!rawTail) {
      res.status(400).send('Missing proxied URL.');
      return;
    }

    let targetUrl = '';
    try {
      const hashIdx = rawTail.indexOf('#');
      const noHash = hashIdx >= 0 ? rawTail.slice(0, hashIdx) : rawTail;
      const qIdx = noHash.indexOf('?');
      const mainPart = qIdx >= 0 ? noHash.slice(0, qIdx) : noHash;
      const extraSearch = qIdx >= 0 ? noHash.slice(qIdx) : '';
      let decoded = decodeURIComponent(mainPart);

      if (!/^https?:\/\//i.test(decoded)) {
        const ref = typeof req.headers.referer === 'string' ? req.headers.referer : '';
        const refIdx = ref.indexOf('/scramjet/');
        if (refIdx >= 0) {
          const refRaw = ref.slice(refIdx + '/scramjet/'.length).split('?')[0].split('#')[0];
          const refBase = decodeURIComponent(refRaw);
          if (/^https?:\/\//i.test(refBase)) {
            decoded = new URL(decoded, refBase).href;
          }
        }
      }

      if (extraSearch && /^https?:\/\//i.test(decoded)) {
        const extra = new URLSearchParams(extraSearch.slice(1));
        extra.delete('type');
        extra.delete('dest');
        extra.delete('topFrame');
        extra.delete('parentFrame');
        const u = new URL(decoded);
        extra.forEach((v, k) => u.searchParams.set(k, v));
        decoded = u.href;
      }
      targetUrl = decoded;
    } catch {
      res.status(400).send('Invalid proxied URL.');
      return;
    }

    if (!/^https?:\/\//i.test(targetUrl)) {
      res.status(400).send('Only public http:// and https:// URLs are supported.');
      return;
    }

    try {
      const page = await fetchPublicPage(targetUrl, 5, 15 * 1024 * 1024);
      const lowerCt = page.contentType.toLowerCase();

      if (lowerCt.includes('text/html') || lowerCt.includes('application/xhtml+xml')) {
        let html = page.body.toString('utf8');
        html = html.replace(/<meta[^>]+http-equiv=["']?content-security-policy["']?[^>]*>/gi, '');
        html = html.replace(/<base[^>]*>/gi, '');
        const safeBase = escHtmlAttr(page.finalUrl);
        const safeJsUrl = JSON.stringify(page.finalUrl).replace(/</g, '\\u003c');
        const navHook =
          `<base href="${safeBase}" target="_self">` +
          `<script>(function(){` +
          `document.addEventListener('click',function(e){` +
          `var a=e.target&&e.target.closest?e.target.closest('a[href]'):null;` +
          `if(!a)return;` +
          `var raw=a.getAttribute('href')||'';` +
          `if(!raw||raw.charAt(0)==='#')return;` +
          `try{var u=new URL(raw,${safeJsUrl});` +
          `if(u.protocol==='http:'||u.protocol==='https:'){` +
          `e.preventDefault();` +
          `location.href='/scramjet/'+encodeURIComponent(u.href);` +
          `}}catch(err){}` +
          `},true);` +
          `document.addEventListener('submit',function(e){` +
          `var f=e.target;` +
          `if(!f||!f.tagName)return;` +
          `var m=(f.getAttribute('method')||'get').toLowerCase();` +
          `if(m!=='get')return;` +
          `try{` +
          `var act=f.getAttribute('action')||${safeJsUrl};` +
          `var u=new URL(act,${safeJsUrl});` +
          `var fd=new FormData(f);` +
          `fd.forEach(function(v,k){if(typeof v==='string')u.searchParams.set(k,v);});` +
          `if(u.protocol==='http:'||u.protocol==='https:'){` +
          `e.preventDefault();` +
          `location.href='/scramjet/'+encodeURIComponent(u.href);` +
          `}}catch(err){}` +
          `},true);` +
          `try{window.parent.postMessage({type:'ff-loaded',url:${safeJsUrl},title:document.title||''},'*');}catch(e){}` +
          `window.addEventListener('DOMContentLoaded',function(){` +
          `try{window.parent.postMessage({type:'ff-loaded',url:${safeJsUrl},title:document.title||''},'*');}catch(e){}` +
          `});` +
          `})();</script>`;

        if (/<head[^>]*>/i.test(html)) {
          html = html.replace(/<head[^>]*>/i, (m) => `${m}${navHook}`);
        } else {
          html = `${navHook}${html}`;
        }

        res.status(page.statusCode >= 400 ? page.statusCode : 200);
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.send(html);
        return;
      }

      res.status(page.statusCode >= 400 ? page.statusCode : 200);
      res.setHeader('Content-Type', page.contentType);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.send(page.body);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unable to reach proxied target.';
      res.status(502).setHeader('Content-Type', 'text/html; charset=utf-8').send(
        `<!DOCTYPE html><html><body style="background:#1c1b22;color:#e4e4e7;font-family:sans-serif;padding:40px 28px;max-width:560px;margin:0 auto">` +
          `<h2 style="margin:0 0 8px;font-size:18px;font-weight:600">Unable to connect</h2>` +
          `<p style="color:#a1a1aa;font-size:13px;line-height:1.5">${escHtmlAttr(msg)}</p>` +
          `</body></html>`
      );
    }
  });

  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`sw0rdOS server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer();
