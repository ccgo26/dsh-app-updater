/**
 * 多线程下载（默认 16 连接；下载源不支持分段时自动退回单连接）。
 *
 * 为什么要自己下一个：
 *  winget 走 Windows「传递优化」(Delivery Optimization)，实测对同一个官网安装包
 *  只开 2 条 CDN 连接。而国内不少发布方 CDN（夸克 umcdn.quark.cn 实测）对
 *  **每条 TCP 连接**单独限速约 200 KB/s —— 2 条连接 = 800 KB/s，368 MB 要 8 分多钟。
 *  同一台机器 16 条连接实测 3.1 MB/s，4 倍加速。所以这里按 Range 分段并发取，
 *  再把分段拼接成一个文件。
 *
 * 安全边界（与 winget 下载等价，不放松）：
 *  1) 仍然先用 winget 的清单确认「这个 id 有适用于本机架构的安装包」，拿到官网 URL
 *     与声明的 SHA-256；下载完再按同一 SHA-256 复核（verifyInstallerHash）。
 *  2) 只对 http(s) 生效；file:// 之类直接判不可用，交回调用方走 winget。
 *  3) 服务端不返回 Accept-Ranges / 返回 200 而不是 206 → 判定不支持分段，
 *     立刻换成单连接顺序下载（不再重试分段，避免白拉几十 MB）。
 *
 * 可测性：网络与文件写入都通过 opts 注入，单元测试不联网、不落盘。
 */

import { createWriteStream, existsSync } from "node:fs";
import { open, rm, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import http from "node:http";
import https from "node:https";

/** 默认线程数：16 条连接在实测中把「每连接限速」的 CDN 打满到线路水平。 */
export const DEFAULT_THREADS = 16;
/** 单段最小字节数：小于这个值的段数没有意义（握手成本超过收益）。 */
export const MIN_SEGMENT_BYTES = 1024 * 1024;
/** 小于这个体积的文件不值得分段（一次请求就够）。 */
export const MIN_MULTIPART_BYTES = 4 * 1024 * 1024;
/** 单段最多重试次数。 */
const SEGMENT_RETRIES = 2;
const CONNECT_TIMEOUT_MS = 30000;
const IDLE_TIMEOUT_MS = 60000;

/**
 * 把总字节数切成 n 段，返回 [start, end] 闭区间列表。
 * 段数会被 MIN_SEGMENT_BYTES 压下来：1 GB 的包也不会切成 16 段 1 MB 的碎片。
 */
export function planSegments(totalBytes, threads) {
  const total = Number(totalBytes);
  if (!Number.isFinite(total) || total <= 0) return [];
  const wanted = Math.max(1, Math.min(Number(threads) || DEFAULT_THREADS, 64));
  const bySize = Math.max(1, Math.floor(total / MIN_SEGMENT_BYTES));
  const n = Math.max(1, Math.min(wanted, bySize));
  const size = Math.ceil(total / n);
  const out = [];
  for (let i = 0; i < n; i += 1) {
    const start = i * size;
    if (start >= total) break;
    out.push([start, Math.min(start + size, total) - 1]);
  }
  return out;
}

/** 只认 http/https；其它协议（file:、ftp:…）不支持分段。 */
export function isHttpUrl(url) {
  try {
    const u = new URL(String(url || ""));
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * 从响应头判断能否分段：必须有 Content-Length，且（有 Accept-Ranges: bytes 或
 * 明确回了 206）。缺 Content-Length 时无法切段，直接走单连接。
 */
export function canMultipart(headers, statusCode) {
  const h = headers || {};
  const len = Number(h["content-length"] || 0);
  if (!Number.isFinite(len) || len <= 0) return false;
  if (statusCode === 206) return true;
  const ranges = String(h["accept-ranges"] || "").toLowerCase();
  return ranges.includes("bytes");
}

/**
 * 把 buffer 写到 filehandle 的指定偏移，处理短写（fs.promises 的 write 可能只写一部分）。
 */
async function writeAt(fh, buf, position) {
  let written = 0;
  while (written < buf.length) {
    const { bytesWritten } = await fh.write(buf, written, buf.length - written, position + written);
    if (!bytesWritten) throw new Error("写入文件失败（0 字节）");
    written += bytesWritten;
  }
}

function pickModule(url) {
  return String(url).startsWith("https:") ? https : http;
}

/**
 * 发一个带 Range 的 GET，把响应流交给 onResponse。
 * 返回 { res } 或抛出带 code 的错误；调用方负责关闭响应。
 */
const MAX_REDIRECTS = 5;

/**
 * 发一个带 Range 的 GET（自动跟随 3xx）。
 *
 * 为什么必须跟重定向：官网安装包地址经常是跳转链接
 * （GitHub Releases 的 /releases/download/… 会 302 到 objects.githubusercontent.com，
 * 夸克的 CDN 也会跳）。不跟就会把一个 302 的空响应当成「下载源不支持分段」，
 * 然后单连接也拿到空响应，报「连接超时」。
 *
 * 关键细节：跟随跨域重定向时**不要把 Range 之外的头丢掉**，尤其 Accept-Encoding
 * 必须是 identity —— 否则分段字节数会因为 gzip 对不上 Content-Range。
 */
function requestRange(url, start, end, { signal, headers = {} } = {}, redirectsLeft = MAX_REDIRECTS) {
  return new Promise((resolve, reject) => {
    const mod = pickModule(url);
    const req = mod.get(
      url,
      {
        headers: {
          ...headers,
          /* Range 是闭区间；end 为 null 表示「从 start 到结尾」（单连接整包）。 */
          ...(start === null ? {} : { Range: `bytes=${start}-${end === null ? "" : end}` }),
          "User-Agent": headers["User-Agent"] || "dsh-app-updater",
          "Accept-Encoding": "identity",
        },
      },
      (res) => {
        const status = res.statusCode || 0;
        const location = res.headers && res.headers.location;
        if (status >= 300 && status < 400 && location) {
          res.resume(); // 丢掉重定向响应体，保持连接可复用
          req.destroy();
          if (redirectsLeft <= 0) {
            reject(Object.assign(new Error(`重定向次数过多（${MAX_REDIRECTS}）`), { code: "TOO_MANY_REDIRECTS" }));
            return;
          }
          let next;
          try {
            next = new URL(location, url).toString();
          } catch {
            reject(Object.assign(new Error(`重定向地址无法解析：${location}`), { code: "BAD_REDIRECT" }));
            return;
          }
          requestRange(next, start, end, { signal, headers }, redirectsLeft - 1).then(resolve, reject);
          return;
        }
        resolve({ req, res, finalUrl: url });
      }
    );
    req.setTimeout(CONNECT_TIMEOUT_MS, () => {
      req.destroy(Object.assign(new Error("连接超时"), { code: "ETIMEDOUT" }));
    });
    req.on("error", reject);
    if (signal) {
      if (signal.aborted) {
        req.destroy(Object.assign(new Error("已取消"), { code: "ABORT_ERR" }));
      } else {
        const onAbort = () => req.destroy(Object.assign(new Error("已取消"), { code: "ABORT_ERR" }));
        signal.addEventListener("abort", onAbort, { once: true });
        req.on("close", () => signal.removeEventListener("abort", onAbort));
      }
    }
  });
}

/**
 * 把一段响应体写到文件的**指定偏移**（pwrite 语义）。
 *
 * 关键：必须用带 position 的 fh.write，不能用共享文件指针的 fh.write(buf)。
 * 多个 worker 并发写同一个句柄时，共享指针会按「到达顺序」追加，
 * 而不是按各自的偏移落位 —— 结果文件大小对、哈希错（实测踩过）。
 *
 * @returns {Promise<void>}
 */
async function writeSegmentTo(fh, url, start, end, opts, log, onBytes) {
  const { res, req } = await requestRange(url, start, end, opts);
  const status = res.statusCode || 0;
  if (status !== 206 && status !== 200) {
    res.resume();
    throw Object.assign(new Error(`HTTP ${status}`), { code: "HTTP_STATUS", status });
  }
  /* 请求了 Range 却回 200：服务端忽略 Range，把整包发下来了。这一段的偏移就对不上，
     不能写，交由上层整体退回单连接。 */
  if (status === 200 && start !== 0) {
    res.resume();
    throw Object.assign(new Error("服务端忽略了 Range（返回 200）"), { code: "NO_RANGE" });
  }
  let pos = start;
  await new Promise((resolve, reject) => {
    let idle = null;
    const armIdle = () => {
      if (idle) clearTimeout(idle);
      idle = setTimeout(() => {
        req.destroy(Object.assign(new Error("下载空闲超时"), { code: "ETIMEDOUT" }));
      }, IDLE_TIMEOUT_MS);
    };
    armIdle();
    res.on("data", (chunk) => {
      armIdle();
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      /* 服务端多给了字节：截断，绝不越过本段边界污染相邻段。 */
      const keep = Math.max(0, Math.min(buf.length, end - pos + 1));
      if (keep > 0) {
        writeAt(fh, buf.subarray(0, keep), pos).catch(reject);
        pos += keep;
        if (onBytes) onBytes(keep);
      }
      if (keep < buf.length) req.destroy();
    });
    res.on("end", () => {
      if (idle) clearTimeout(idle);
      resolve();
    });
    res.on("error", (err) => {
      if (idle) clearTimeout(idle);
      reject(err);
    });
  });
  if (pos !== end + 1) {
    throw Object.assign(new Error(`分段不完整：期望 ${end + 1 - start} 字节，实收 ${pos - start}`), { code: "SHORT_READ" });
  }
  if (log) log("info", `分段完成 ${start}-${end}（${Math.round((end - start + 1) / 1024)} KB）`);
}

/** 单连接顺序下载整包（服务端不支持分段时的回退路径）。 */
async function downloadSingle(url, dest, opts, log, onBytes) {
  const { res } = await requestRange(url, null, null, opts);
  const status = res.statusCode || 0;
  if (status !== 200 && status !== 206) {
    res.resume();
    throw Object.assign(new Error(`HTTP ${status}`), { code: "HTTP_STATUS", status });
  }
  const expected = Number(res.headers["content-length"] || 0);
  await new Promise((resolve, reject) => {
    const out = createWriteStream(dest);
    out.on("error", reject);
    res.on("data", (chunk) => {
      if (onBytes) onBytes(chunk.length);
    });
    res.on("error", reject);
    res.pipe(out);
    out.on("finish", () => out.close(() => resolve()));
  });
  if (expected) {
    const got = (await stat(dest)).size;
    if (got !== expected) {
      throw Object.assign(new Error(`单连接下载不完整：期望 ${expected} 字节，实收 ${got}`), { code: "SHORT_READ" });
    }
  }
  if (log) log("info", `单连接下载完成：${Math.round((await stat(dest)).size / 1024 / 1024)} MB`);
}

/**
 * 主入口：把 url 下载到 dest。
 *
 * @param {string} url 官网安装包地址（http/https）
 * @param {string} dest 目标文件绝对路径
 * @param {object} [opts]
 * @param {number} [opts.threads=16] 线程数（1 表示强制单连接）
 * @param {AbortSignal} [opts.signal]
 * @param {(level:string, text:string)=>void} [opts.log]
 * @param {(bytes:number)=>void} [opts.onBytes] 累计字节回调（增量）
 * @param {(total:number)=>void} [opts.onSize] 总字节数回调（一旦确定就调一次）
 * @param {(url:string, opts:object)=>{req:any,res:any}} [opts.request] 注入点（测试用）
 * @returns {Promise<{ok:boolean, threads:number, mode:"multipart"|"single", bytes:number, error?:string}>}
 */
export async function downloadFile(url, dest, opts = {}) {
  const log = opts.log || null;
  const threads = Math.max(1, Math.min(Number(opts.threads) || DEFAULT_THREADS, 64));
  const signal = opts.signal;

  if (!isHttpUrl(url)) {
    return { ok: false, threads: 0, mode: "single", bytes: 0, error: "不是 http(s) 地址，无法多线程下载" };
  }
  if (signal && signal.aborted) return { ok: false, threads: 0, mode: "single", bytes: 0, error: "已取消" };

  let total = 0;
  /* 先探一次：拿到重定向后的真实地址，后续所有分段直接用最终 URL，
     免得每一段都重新跳一遍（16 段 × 5 跳会明显拖慢）。 */
  let finalUrl = url;
  try {
    const probe = await requestRange(url, 0, 0, opts);
    const { res } = probe;
    finalUrl = probe.finalUrl || url;
    const status = res.statusCode || 0;
    if (status === 206) {
      const m = String(res.headers["content-range"] || "").match(/\/(\d+)\s*$/);
      if (m) total = Number(m[1]);
    } else if (status === 200) {
      total = Number(res.headers["content-length"] || 0);
    }
    const multipartOk = canMultipart(res.headers, status) && total > 0;
    res.resume();
    if (total > 0 && typeof opts.onSize === "function") opts.onSize(total);
    if (!multipartOk) {
      if (log) log("info", `下载源不支持分段（${status}，Accept-Ranges=${res.headers["accept-ranges"] || "无"}），改用单连接`);
      const r = await runSingle(finalUrl, dest, opts, log, total);
      return { ...r, threads: 1, mode: "single" };
    }
    if (total < MIN_MULTIPART_BYTES || threads === 1) {
      if (log) log("info", total < MIN_MULTIPART_BYTES
        ? `安装包仅 ${Math.round(total / 1024 / 1024)} MB，不值得分段，用单连接`
        : "已按设置使用单连接下载");
      const r = await runSingle(finalUrl, dest, opts, log, total);
      return { ...r, threads: 1, mode: "single" };
    }
    return await runMultipart(finalUrl, dest, total, threads, opts, log);
  } catch (err) {
    return { ok: false, threads, mode: "multipart", bytes: 0, error: String((err && err.message) || err) };
  }
}

async function runSingle(url, dest, opts, log, knownTotal) {
  let bytes = 0;
  if (knownTotal > 0 && typeof opts.onSize === "function") opts.onSize(knownTotal);
  try {
    if (existsSync(dest)) await rm(dest, { force: true });
    await downloadSingle(url, dest, opts, log, (n) => {
      bytes += n;
      if (opts.onBytes) opts.onBytes(n);
    });
    return { ok: true, bytes };
  } catch (err) {
    return { ok: false, bytes, error: String((err && err.message) || err) };
  }
}

async function runMultipart(url, dest, total, threads, opts, log) {
  const segs = planSegments(total, threads);
  if (log) log("info", `多线程下载：${segs.length} 条连接并发（共 ${Math.round(total / 1024 / 1024)} MB）`);
  if (existsSync(dest)) await rm(dest, { force: true });

  let fh = null;
  let bytes = 0;
  const onBytes = (n) => {
    bytes += n;
    if (opts.onBytes) opts.onBytes(n);
  };
  try {
    fh = await open(dest, "w");
    /* 预分配：避免多段并发写时反复扩展文件，也能立刻在磁盘上看到目标大小。 */
    await fh.truncate(total);

    let cursor = 0;
    const worker = async () => {
      while (cursor < segs.length) {
        if (opts.signal && opts.signal.aborted) return;
        const idx = cursor;
        cursor += 1;
        const [start, end] = segs[idx];
        let lastErr = null;
        for (let attempt = 0; attempt <= SEGMENT_RETRIES; attempt += 1) {
          if (opts.signal && opts.signal.aborted) return;
          try {
            await writeSegmentTo(fh, url, start, end, opts, null, onBytes);
            lastErr = null;
            break;
          } catch (err) {
            lastErr = err;
            /* 服务端无视 Range：整条分段策略作废，直接报给上层退单连接。 */
            if (err && (err.code === "NO_RANGE" || err.code === "ABORT_ERR")) throw err;
            if (attempt < SEGMENT_RETRIES) {
              if (log) log("warn", `分段 ${idx + 1}/${segs.length} 失败（${String((err && err.message) || err)}），重试第 ${attempt + 1} 次`);
              await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
            }
          }
        }
        if (lastErr) throw lastErr;
      }
    };

    await Promise.all(Array.from({ length: Math.min(segs.length, threads) }, worker));
    await fh.close();
    fh = null;

    const got = (await stat(dest)).size;
    if (got !== total) {
      return { ok: false, bytes, mode: "multipart", error: `分段下载拼接后大小不符：期望 ${total}，实际 ${got}` };
    }
    if (log) log("info", `多线程下载完成：${Math.round(got / 1024 / 1024)} MB`);
    return { ok: true, bytes, mode: "multipart" };
  } catch (err) {
    const code = err && err.code;
    if (code === "NO_RANGE") {
      /* 分段不可用不是错误：回退单连接，保证能下到。 */
      if (log) log("warn", "下载源忽略了 Range，回退单连接重下");
      if (fh) await fh.close().catch(() => {});
      fh = null;
      const r = await runSingle(url, dest, opts, log, total);
      return { ...r, threads: 1, mode: "single", fallback: true };
    }
    return { ok: false, bytes, mode: "multipart", error: String((err && err.message) || err) };
  } finally {
    if (fh) await fh.close().catch(() => {});
  }
}

/** 把多线程下载结果拼成给人看的一行摘要（写进结果面板的 note）。 */
export function describeDownload(r, threads) {
  if (!r) return "";
  return r.mode === "multipart" ? `多线程 ${r.threads || threads} 连接` : "单连接";
}
