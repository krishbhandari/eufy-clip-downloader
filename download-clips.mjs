#!/usr/bin/env node
// Eufy clip downloader
//
// Signs in to Eufy, reads the list of recorded events from a HomeBase 3, downloads each clip of one
// camera over the local network, and saves it as an MP4 file (one folder per day). Clips that were
// already saved are skipped, so it is safe to run every hour.
//
// Usage:
//   node download-clips.mjs --setup          first-time setup: asks for the account, signs in, picks the camera
//   node download-clips.mjs --list-cameras   show the cameras on the account
//   node download-clips.mjs                  download new clips (this is what the hourly schedule runs)
//   node download-clips.mjs --days 7         look further back than the configured DAYS_BACK
//   node download-clips.mjs --dump-records   also save the raw event rows to data/records-*.json (for debugging)

import { EufyMega, FileSessionStore, FileFcmStore, LoginStatus } from "@mega-yfue/eufy-sdk";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = process.env.EUFY_DATA_DIR || path.join(HERE, "data");
const CONFIG_FILE = path.join(DATA_DIR, "config.json");
const STATE_FILE = path.join(DATA_DIR, "downloaded.json");
const LOCK_FILE = path.join(DATA_DIR, "run.lock");

const DB_QUERY_LOCAL = 10017; // CMD_DATABASE_QUERY_LOCAL: date-ranged query of the station's event table
const PAGE_SIZE = 50;
const MAX_PAGES = 60;
const DOWNLOAD_TIMEOUT_MS = 180_000;

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const flagValue = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

function log(...parts) {
  console.log(`[${new Date().toLocaleString()}]`, ...parts);
}

// ---------- config ----------

function loadConfig() {
  if (!fs.existsSync(CONFIG_FILE)) return null;
  return JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8"));
}

function saveConfig(cfg) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2), { mode: 0o600 });
  fs.chmodSync(CONFIG_FILE, 0o600);
}

function resolveOutputDir(cfg) {
  const dir = cfg.outputDir || path.join(os.homedir(), "Camera Clips");
  return dir.startsWith("~") ? path.join(os.homedir(), dir.slice(1)) : path.resolve(HERE, dir);
}

// ---------- prompts ----------

let rl;
function prompts() {
  if (!rl) rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return rl;
}
async function ask(question, fallback = "") {
  const answer = (await prompts().question(fallback ? `${question} [${fallback}]: ` : `${question}: `)).trim();
  return answer || fallback;
}
async function askSecret(question) {
  // Read the password without showing it.
  if (!process.stdin.isTTY) return ask(question);
  rl?.close();
  rl = undefined;
  process.stdout.write(`${question}: `);
  const stdin = process.stdin;
  stdin.setRawMode(true);
  stdin.resume();
  stdin.setEncoding("utf8");
  return new Promise((resolve, reject) => {
    let value = "";
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === "\r" || ch === "\n" || ch === "\u0004") {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.off("data", onData);
          process.stdout.write("\n");
          return resolve(value.trim());
        } else if (ch === "\u0003") {
          stdin.setRawMode(false);
          return reject(new Error("Cancelled."));
        } else if (ch === "\u007f" || ch === "\b") {
          value = value.slice(0, -1);
        } else {
          value += ch;
        }
      }
    };
    stdin.on("data", onData);
  });
}

// ---------- sign-in ----------

function makeClient(cfg) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  return new EufyMega({
    email: cfg.email,
    password: cfg.password,
    countryCode: cfg.country || "US",
    store: new FileSessionStore(path.join(DATA_DIR, "session.json")),
    pushStore: new FileFcmStore(path.join(DATA_DIR, "push.json")),
  });
}

async function signIn(eufy, { interactive }) {
  let res = await eufy.login();
  for (let attempt = 0; attempt < 5 && res.status !== LoginStatus.Ok; attempt++) {
    if (!interactive) {
      throw new Error(
        `Eufy asked for ${res.status === LoginStatus.Captcha ? "a captcha" : "a verification code"}. ` +
          `Run the setup again (double-click "Set up.command") to sign in.`,
      );
    }
    if (res.status === LoginStatus.Captcha) {
      const file = path.join(DATA_DIR, "captcha.png");
      const b64 = String(res.image).replace(/^data:image\/\w+;base64,/, "");
      fs.writeFileSync(file, Buffer.from(b64, "base64"));
      if (process.platform === "darwin") spawn("open", [file], { stdio: "ignore", detached: true }).unref();
      console.log(`\nEufy wants a captcha. The picture is open (or saved at ${file}).`);
      res = await eufy.solveCaptcha(await ask("Type the characters in the picture"));
    } else if (res.status === LoginStatus.TwoFactor) {
      console.log("\nEufy sent a verification code to the account's email.");
      res = await eufy.submitVerifyCode(await ask("Type the code"));
    } else {
      throw new Error(`Unexpected sign-in result: ${JSON.stringify(res)}`);
    }
  }
  if (res.status !== LoginStatus.Ok) throw new Error("Could not sign in to Eufy.");
}

async function listCameras(eufy) {
  const devices = await eufy.getDevices();
  // Cameras attached to a HomeBase (the HomeBase is where the clips are stored).
  return devices.filter((d) => d.deviceClass === "camera" && d.stationSn && d.stationSn !== d.sn);
}

function describe(d) {
  return `${d.name || "(no name)"}  serial ${d.sn}  model ${d.model}  HomeBase ${d.stationSn}`;
}

// ---------- event list ----------

function toDateArg(d) {
  return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}`;
}

/** Flatten the station's reply ([{table_name, payload:[rows]}], or plain rows) into history rows. */
function historyRows(data) {
  const rows = [];
  for (const item of data || []) {
    if (item && Array.isArray(item.payload)) {
      if (!item.table_name || item.table_name === "history_record_info") rows.push(...item.payload);
    } else if (item && typeof item === "object" && (item.storage_path || item.start_time)) {
      rows.push(item);
    }
  }
  return rows;
}

/** The station's own name for a clip: its start time as yyyyMMddHHmmss. */
function recordingName(row) {
  const fromPath = String(row.storage_path || "").match(/(\d{14})(?!.*\d{14})/);
  if (fromPath) return fromPath[1];
  const digits = String(row.start_time || "").replace(/\D/g, "");
  return digits.length >= 14 ? digits.slice(0, 14) : undefined;
}

async function readEvents(eufy, stationSn, days) {
  const end = new Date();
  const start = new Date();
  start.setDate(start.getDate() - days);
  const all = new Map();
  let cursor = "0";
  for (let page = 0; page < MAX_PAGES; page++) {
    const data = await eufy.readStationTable(stationSn, "history_record_info", {
      timeoutMs: 30_000,
      innerCmd: DB_QUERY_LOCAL,
      query: {
        count: PAGE_SIZE,
        start_date: toDateArg(start),
        end_date: toDateArg(end),
        start_time: cursor,
        event_type: 0,
        ai_type: 0,
        storage_cloud: -1,
        trigger_type: 0,
        detection_type: 0,
        flag: 0,
      },
    });
    const rows = historyRows(data);
    let added = 0;
    for (const row of rows) {
      const key = `${row.device_sn}|${row.record_id ?? recordingName(row)}`;
      if (!all.has(key)) {
        all.set(key, row);
        added++;
      }
    }
    if (flag("--dump-records")) {
      fs.writeFileSync(path.join(DATA_DIR, `records-page${page}.json`), JSON.stringify(data, null, 2));
    }
    if (rows.length < PAGE_SIZE || added === 0) break;
    const oldest = rows.map(recordingName).filter(Boolean).sort()[0];
    if (!oldest || oldest === cursor) break;
    cursor = oldest;
  }
  return [...all.values()];
}

// ---------- download + MP4 ----------

function ffmpegPath(cfg) {
  return cfg.ffmpegPath || process.env.FFMPEG_PATH || null;
}

async function resolveFfmpeg(cfg) {
  const configured = ffmpegPath(cfg);
  if (configured) return configured;
  try {
    const mod = await import("ffmpeg-static");
    if (mod.default && fs.existsSync(mod.default)) return mod.default;
  } catch {}
  return "ffmpeg";
}

function run(cmd, cmdArgs) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, cmdArgs, { stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    p.stderr.on("data", (b) => (err = (err + b).slice(-4000)));
    p.on("error", reject);
    p.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`${cmd} exited ${code}: ${err}`))));
  });
}

async function writeMp4(ffmpeg, rec, outFile) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "eufy-clip-"));
  try {
    const codec = rec.codec === "h265" ? "hevc" : "h264";
    const videoFile = path.join(tmp, `video.${codec}`);
    fs.writeFileSync(videoFile, rec.video);
    const fps = rec.fps && Number.isFinite(rec.fps) && rec.fps > 0 ? Math.round(rec.fps * 100) / 100 : 15;
    const ffArgs = ["-y", "-loglevel", "error", "-fflags", "+genpts", "-framerate", String(fps), "-f", codec, "-i", videoFile];
    if (rec.audio && rec.audio.length) {
      const audioFile = path.join(tmp, "audio.aac");
      fs.writeFileSync(audioFile, rec.audio);
      ffArgs.push("-f", "aac", "-i", audioFile, "-map", "0:v", "-map", "1:a");
    }
    ffArgs.push("-c", "copy");
    if (codec === "hevc") ffArgs.push("-tag:v", "hvc1"); // plays in QuickTime
    ffArgs.push("-movflags", "+faststart", outFile + ".part.mp4");
    await run(ffmpeg, ffArgs);
    fs.renameSync(outFile + ".part.mp4", outFile);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function safeName(s) {
  return String(s || "camera").replace(/[^\w\- ]+/g, "").trim().replace(/\s+/g, "-") || "camera";
}

function loadState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
  } catch {
    return { downloaded: {} };
  }
}
function saveState(state) {
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
}

/**
 * Run the on-clip command (e.g. the face counter) on one clip and read its result from the LAST line it prints:
 *   - a number                 -> faces = that number
 *   - a JSON object            -> its fields (a "faces" field, if present, goes in the Faces column)
 *   - anything else / nothing  -> no result
 */
async function runOnClip(command, file) {
  if (!command) return { ran: false };
  return new Promise((resolve) => {
    const p = spawn(`${command} "${file.replace(/(["\\$`])/g, "\\$1")}"`, { shell: true, stdio: ["ignore", "pipe", "inherit"] });
    let out = "";
    p.stdout.on("data", (b) => {
      process.stdout.write(b);
      out = (out + b).slice(-20000);
    });
    p.on("close", (code) => {
      if (code !== 0) log(`  The on-clip command exited with code ${code}.`);
      resolve({ ran: true, code, ...parseResult(out) });
    });
    p.on("error", (e) => {
      log(`  The on-clip command could not start: ${e.message}`);
      resolve({ ran: true, code: -1 });
    });
  });
}

function parseResult(output) {
  const last = String(output).trim().split(/\r?\n/).filter((l) => l.trim()).pop()?.trim();
  if (!last) return {};
  if (/^-?\d+(\.\d+)?$/.test(last)) return { faces: Number(last) };
  try {
    const obj = JSON.parse(last);
    if (obj && typeof obj === "object" && !Array.isArray(obj)) {
      const { faces, face_count, count, ...rest } = obj;
      const n = faces ?? face_count ?? count;
      return { faces: n === undefined ? undefined : Number(n), details: Object.keys(rest).length ? rest : undefined };
    }
  } catch {}
  return { details: { output: last.slice(0, 500) } };
}

// ---------- results: local CSV + Google Sheet ----------

const RESULT_COLUMNS = ["clip_date", "clip_time", "camera", "faces", "duration_s", "file", "details", "logged_at"];
const SHEET_QUEUE = path.join(DATA_DIR, "sheet-queue.jsonl");

function csvCell(v) {
  const s = v === undefined || v === null ? "" : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function appendCsv(outRoot, row) {
  const file = path.join(outRoot, "results.csv");
  const fresh = !fs.existsSync(file);
  fs.mkdirSync(outRoot, { recursive: true });
  const line = RESULT_COLUMNS.map((c) => csvCell(row[c])).join(",") + "\n";
  fs.appendFileSync(file, (fresh ? RESULT_COLUMNS.join(",") + "\n" : "") + line);
}

function queueForSheet(row) {
  fs.appendFileSync(SHEET_QUEUE, JSON.stringify(row) + "\n");
}

/** Send every queued row to the Google Sheet. Rows that can't be sent stay queued for the next run. */
async function flushSheet(cfg) {
  if (!cfg.sheetUrl || !fs.existsSync(SHEET_QUEUE)) return;
  const rows = fs.readFileSync(SHEET_QUEUE, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  if (!rows.length) return;
  try {
    const res = await fetch(cfg.sheetUrl, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" }, // Apps Script reads the raw body
      body: JSON.stringify({ token: cfg.sheetToken || "", rows }),
      redirect: "follow",
      signal: AbortSignal.timeout(60_000),
    });
    const text = await res.text();
    let reply;
    try {
      reply = JSON.parse(text);
    } catch {
      throw new Error(`the Sheet answered with something unexpected (HTTP ${res.status}). Check the web app URL and that it is deployed for "Anyone".`);
    }
    if (!reply.ok) throw new Error(reply.error || "the Sheet refused the rows");
    fs.rmSync(SHEET_QUEUE, { force: true });
    log(`Sent ${rows.length} row(s) to the Google Sheet (${reply.added ?? "?"} new).`);
  } catch (e) {
    log(`Couldn't send results to the Google Sheet yet (${e.message}). They'll be sent on the next run.`);
  }
}

export { parseResult, runOnClip, appendCsv, queueForSheet, flushSheet };

/** Cameras from the config: the list, or the single camera an older setup saved. */
function configuredCameras(cfg) {
  if (Array.isArray(cfg?.cameras)) return cfg.cameras;
  if (cfg?.cameraSn) return [{ sn: cfg.cameraSn, name: cfg.cameraName || cfg.cameraSn }];
  return [];
}

// ---------- modes ----------

async function setup() {
  console.log("\n=== Eufy clip downloader setup ===\n");
  const old = loadConfig() || {};
  const cfg = { ...old };
  cfg.email = await ask("Eufy account email", old.email);
  const pw = await askSecret(old.password ? "Eufy password (press Enter to keep the saved one)" : "Eufy password");
  if (pw) cfg.password = pw;
  cfg.country = (await ask("Country code of the account", old.country || "US")).toUpperCase();
  saveConfig(cfg);

  const eufy = makeClient(cfg);
  console.log("\nSigning in to Eufy...");
  await signIn(eufy, { interactive: true });
  console.log("Signed in.\n");

  const cams = await listCameras(eufy);
  if (!cams.length) throw new Error("No cameras attached to a HomeBase were found on this account.");
  cams.forEach((c, i) => console.log(`  ${i + 1}. ${describe(c)}`));
  const previous = configuredCameras(old).map((c) => c.sn);
  const defaultPick = previous.length
    ? cams.map((c, i) => (previous.includes(c.sn) ? i + 1 : 0)).filter(Boolean).join(",") || "all"
    : "all";
  const answer = await ask(
    "\nWhich cameras should clips be downloaded from? Type numbers separated by commas (e.g. 1,3), or all",
    defaultPick,
  );
  const picked =
    answer.toLowerCase() === "all"
      ? cams
      : answer.split(/[ ,]+/).filter(Boolean).map((n) => {
          const cam = cams[Number(n) - 1];
          if (!cam) throw new Error(`${n} is not in the list.`);
          return cam;
        });
  if (!picked.length) throw new Error("No camera was chosen.");
  cfg.cameras = picked.map((c) => ({ sn: c.sn, name: c.name || c.sn }));
  delete cfg.cameraSn;
  delete cfg.cameraName;
  cfg.outputDir = await ask("Folder to save clips in", old.outputDir || "~/Camera Clips");
  cfg.daysBack = Number(await ask("How many days back to look on each run", String(old.daysBack ?? 1))) || 1;
  cfg.onClipCommand = await ask(
    "Command to run on each new clip, e.g. a face-counting script (press Enter to skip)",
    old.onClipCommand || "",
  );
  console.log(
    "\nOptional: send results to a Google Sheet. Paste the web app URL from the Sheet's Apps Script\n" +
      "(see \"Google Sheet\" in the README), or press Enter to skip. Type - to remove a saved one.",
  );
  const url = await ask("Google Sheet web app URL", old.sheetUrl || "");
  if (url === "-") {
    delete cfg.sheetUrl;
    delete cfg.sheetToken;
  } else if (url) {
    if (!/^https:\/\/script\.google\.com\/macros\/s\/[\w-]+\/exec/.test(url)) {
      console.log("That doesn't look like an Apps Script web app URL (it should end in /exec). Saving it anyway.");
    }
    cfg.sheetUrl = url;
    cfg.sheetToken = await ask("Sheet password (the TOKEN you set in the Apps Script)", old.sheetToken || "");
  }
  saveConfig(cfg);
  if (cfg.sheetUrl) {
    queueForSheet({ clip_date: "", clip_time: "", camera: cfg.cameras.map((c) => c.name).join(", "), faces: "", duration_s: "", file: "(setup test)", details: "", logged_at: new Date().toISOString(), test: true });
    console.log("Testing the Google Sheet connection...");
    await flushSheet(cfg);
  }
  console.log(`\nSaved. Clips from ${cfg.cameras.map((c) => `"${c.name}"`).join(", ")} will go to ${resolveOutputDir(cfg)}`);
  await eufy.disconnect().catch(() => {});
}

async function sendOnly() {
  const cfg = loadConfig();
  if (!cfg?.sheetUrl) throw new Error("No Google Sheet is set up. Run the setup again to add one.");
  await flushSheet(cfg);
}

async function listOnly() {
  const cfg = loadConfig();
  if (!cfg) throw new Error("Not set up yet. Run the setup first.");
  const eufy = makeClient(cfg);
  await signIn(eufy, { interactive: process.stdin.isTTY });
  for (const c of await listCameras(eufy)) console.log(describe(c));
  await eufy.disconnect().catch(() => {});
}

async function download() {
  const cfg = loadConfig();
  if (!cfg || !configuredCameras(cfg).length) throw new Error("Not set up yet. Run the setup first.");
  const days = Number(flagValue("--days")) || cfg.daysBack || 1;
  const outRoot = resolveOutputDir(cfg);
  const ffmpeg = await resolveFfmpeg(cfg);

  // Only one run at a time (the hourly schedule could overlap a long first run).
  try {
    const fd = fs.openSync(LOCK_FILE, "wx");
    fs.writeSync(fd, String(process.pid));
    fs.closeSync(fd);
  } catch {
    const pid = Number(fs.readFileSync(LOCK_FILE, "utf8"));
    let alive = false;
    try {
      process.kill(pid, 0);
      alive = true;
    } catch {}
    if (alive) {
      log(`Another run (process ${pid}) is still going. Skipping this one.`);
      return;
    }
    fs.writeFileSync(LOCK_FILE, String(process.pid));
  }

  const eufy = makeClient(cfg);
  try {
    log("Signing in to Eufy...");
    await signIn(eufy, { interactive: process.stdin.isTTY });
    const cams = await listCameras(eufy);
    const wanted = configuredCameras(cfg);
    const state = loadState();
    let saved = 0;
    let failed = 0;

    // Read each HomeBase's event list once, then work through its cameras one at a time.
    const stationRows = new Map();
    for (const want of wanted) {
      const cam = cams.find((c) => c.sn === want.sn);
      if (!cam) {
        log(`Camera "${want.name}" (${want.sn}) is not on this account any more. Skipping it; run the setup again to update the list.`);
        continue;
      }
      if (!stationRows.has(cam.stationSn)) {
        log(`Reading the event list for the last ${days} day(s) from HomeBase ${cam.stationSn}...`);
        stationRows.set(cam.stationSn, await readEvents(eufy, cam.stationSn, days));
      }
      const rows = stationRows.get(cam.stationSn).filter((r) => r.device_sn === cam.sn || (!r.device_sn && wanted.length === 1));
      log(`Found ${rows.length} event(s) for "${want.name}".`);
      if (!rows.length) continue;

      const device = await eufy.getDevice(cam.sn);
      const dl = device.camera?.()?.downloadRecording;
      if (typeof dl !== "function") {
        log(
          `The Eufy library does not offer clip downloads for "${want.name}" (model ${cam.model}) on this HomeBase yet. ` +
            "Skipping it. Please send this log to whoever set this up.",
        );
        failed += rows.length;
        continue;
      }

      for (const row of rows.sort((a, b) => String(recordingName(a)).localeCompare(String(recordingName(b))))) {
        const name = recordingName(row);
        if (!name) continue;
        const key = `${cam.sn}/${name}`;
        const day = `${name.slice(0, 4)}-${name.slice(4, 6)}-${name.slice(6, 8)}`;
        const dir = path.join(outRoot, day);
        const file = path.join(dir, `${safeName(want.name)}_${day}_${name.slice(8, 10)}-${name.slice(10, 12)}-${name.slice(12, 14)}.mp4`);
        if (state.downloaded[key] && fs.existsSync(file)) continue;
        fs.mkdirSync(dir, { recursive: true });
        try {
          const rec = await dl({ recording: name, cipherId: Number(row.cipher_id) || 0, timeoutMs: DOWNLOAD_TIMEOUT_MS });
          await writeMp4(ffmpeg, rec, file);
          state.downloaded[key] = { file, savedAt: new Date().toISOString(), durationMs: rec.durationMs };
          saveState(state);
          saved++;
          log(`Saved ${path.relative(outRoot, file)} (${Math.round(rec.durationMs / 1000)}s)`);
          const result = await runOnClip(cfg.onClipCommand, file);
          const resultRow = {
            clip_date: day,
            clip_time: `${name.slice(8, 10)}:${name.slice(10, 12)}:${name.slice(12, 14)}`,
            camera: want.name,
            faces: result.faces ?? "",
            duration_s: Math.round(rec.durationMs / 100) / 10,
            file: path.basename(file),
            details: result.details ? JSON.stringify(result.details) : "",
            logged_at: new Date().toISOString(),
          };
          appendCsv(outRoot, resultRow);
          if (cfg.sheetUrl) queueForSheet(resultRow);
        } catch (e) {
          failed++;
          log(`Could not download clip ${name} from "${want.name}": ${e.reason ? e.reason + ": " : ""}${e.message}`);
        }
      }
    }
    log(`Done. ${saved} new clip(s) saved, ${failed} failed. Clips are in ${outRoot}`);
    await flushSheet(cfg);
  } finally {
    await eufy.disconnect().catch(() => {});
    fs.rmSync(LOCK_FILE, { force: true });
  }
}

// ---------- main ----------

export { historyRows, recordingName, writeMp4, resolveFfmpeg, toDateArg };

const isCli = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
const main = flag("--setup") ? setup : flag("--list-cameras") ? listOnly : flag("--send-results") ? sendOnly : download;
if (isCli) main()
  .then(() => {
    rl?.close();
    process.exit(0);
  })
  .catch((e) => {
    rl?.close();
    const msg = e.message === "fetch failed" ? "Couldn't reach Eufy's servers. Check the internet connection and try again." : e.message;
    console.error(`\nError: ${msg}`);
    process.exit(1);
  });
