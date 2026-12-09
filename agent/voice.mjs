#!/usr/bin/env node
// Machine side of the voice channel.
//
//   node agent/voice.mjs start            open a session, print the QR code
//   node agent/voice.mjs listen           stream what the phone says, one line each
//        [--ack] [--ack-text "..."]       and confirm each one to the phone, no model involved
//   node agent/voice.mjs say "..."        read something out on the phone
//   node agent/voice.mjs drop             close the session
//   node agent/voice.mjs status           list the sessions this machine opened
//
// The listen command is the one with a contract: every line it writes on stdout
// becomes one conversation event in the Claude Code session. Nothing else may
// ever appear there, so all diagnostics go to stderr.

import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const STORE_DIR = join(
  process.env.LOCALAPPDATA || process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"),
  "voice-chat-for-agents",
);
const KEEPALIVE_MS = 60_000;
const MAX_BACKOFF_MS = 30_000;
const DEFAULT_ACK_TEXT = "Vettem.";
const ACK_TIMEOUT_MS = 10_000;

const USAGE = `Usage: node agent/voice.mjs <command> [--session <id>]

  start                       open a session, print the QR code and the commands
  listen [--ack] [--ack-text <text>]
                              print what the phone says, one line per message.
                              --ack confirms every message to the phone at once,
                              without a model ("${DEFAULT_ACK_TEXT}" unless --ack-text);
                              the phone never speaks it over a reading in progress
  say [text]                  read text out on the phone (stdin when no text)
  drop                        close the session for good
  status                      list the sessions this machine opened

--help prints this and touches no session.
`;

const EXIT_OK = 0;
const EXIT_USAGE = 2;
const EXIT_GONE = 3;
const EXIT_CONFIG = 4;

function fail(message, code = EXIT_USAGE) {
  process.stderr.write(`${message}\n`);
  process.exit(code);
}

// ------------------------------------------------------------------- config

function loadConfig() {
  const file = join(HERE, "voice.config.json");
  let fromFile = {};
  if (existsSync(file)) {
    try {
      fromFile = JSON.parse(readFileSync(file, "utf8"));
    } catch (error) {
      fail(`agent/voice.config.json is not valid JSON: ${error.message}`, EXIT_CONFIG);
    }
  }
  const url = (process.env.VOICE_RELAY_URL || fromFile.url || "").replace(/\/+$/, "");
  const secret = process.env.VOICE_RELAY_SECRET || fromFile.secret || "";
  if (!url || !secret) {
    fail(
      "Missing relay URL or secret.\n" +
        "Copy agent/voice.config.example.json to agent/voice.config.json and fill it in,\n" +
        "or set VOICE_RELAY_URL and VOICE_RELAY_SECRET.",
      EXIT_CONFIG,
    );
  }
  return { url, secret };
}

// ------------------------------------------------------------ session store

function ensureStore() {
  // Created up front and checked here, so a missing directory fails now with a
  // readable message instead of inside an error handler later.
  mkdirSync(STORE_DIR, { recursive: true });
  return STORE_DIR;
}

function sessionFile(id) {
  return join(ensureStore(), `${id}.json`);
}

// The record holds the only copy of the agent_token, so it is written to a
// temporary file and renamed into place: a crash mid-write cannot leave half a
// record behind.
function saveSession(session) {
  const file = sessionFile(session.session_id);
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(session, null, 2), "utf8");
  renameSync(temp, file);
}

function listSessions() {
  ensureStore();
  return readdirSync(STORE_DIR)
    .filter((name) => name.endsWith(".json"))
    .map((name) => {
      try {
        return JSON.parse(readFileSync(join(STORE_DIR, name), "utf8"));
      } catch {
        return null;
      }
    })
    .filter(Boolean)
    .sort((a, b) => (b.created_at || 0) - (a.created_at || 0));
}

function resolveSession(explicitId) {
  if (explicitId) {
    const file = sessionFile(explicitId);
    if (!existsSync(file)) fail(`No local record of session ${explicitId}.`, EXIT_GONE);
    return JSON.parse(readFileSync(file, "utf8"));
  }
  const sessions = listSessions();
  if (sessions.length === 0) fail("No open session. Run: node agent/voice.mjs start", EXIT_GONE);
  if (sessions.length > 1) {
    process.stderr.write(`Several sessions are open; using the newest (${sessions[0].session_id}).\n`);
  }
  return sessions[0];
}

// Only `drop` may call this. The record is the only copy of the agent_token;
// once it is gone the session cannot be reached again and the phone needs a
// new pairing link. A close code or a 404 is not proof that the session is
// over (4002 also means "a newer listener took over", and the Worker answers
// 404 for any Durable Object failure), so neither deletes it.
function forgetSession(id) {
  try {
    rmSync(sessionFile(id));
  } catch {
    /* already gone */
  }
}

// -------------------------------------------------------------------- start

async function cmdStart() {
  const { url, secret } = loadConfig();
  let response;
  try {
    response = await fetch(`${url}/api/session`, {
      method: "POST",
      headers: { authorization: `Bearer ${secret}` },
    });
  } catch (error) {
    fail(`Cannot reach the relay at ${url}: ${error.message}`, EXIT_CONFIG);
  }
  if (!response.ok) {
    fail(`The relay refused to open a session (HTTP ${response.status}). Check the secret.`, EXIT_CONFIG);
  }

  const session = await response.json();
  session.created_at = Date.now();
  session.relay_url = url;
  saveSession(session);

  const script = resolve(HERE, "voice.mjs");
  const errFile = join(STORE_DIR, `${session.session_id.slice(0, 8)}.err`);

  await printQr(session.pair_url);
  const image = await writeQrImage(session.pair_url, session.session_id);
  const out = [
    "",
    `Pair URL (single use, valid for ${Math.round(session.expires_in / 60)} minutes):`,
    `  ${session.pair_url}`,
    "",
    ...(image ? ["QR code as an image (block characters do not survive every viewer):", `  ${image}`, ""] : []),
    "Monitor this command in the Claude Code session (--ack confirms each message to the phone):",
    `  node "${script}" listen --session ${session.session_id} --ack 2>>"${errFile}"`,
    "",
    "Speak an answer (whole reply in one call, stdin keeps accents intact):",
    `  node "${script}" say --session ${session.session_id} "Kész van."`,
    "",
    "Close the channel:",
    `  node "${script}" drop --session ${session.session_id}`,
    "",
  ].join("\n");
  process.stdout.write(out);
}

/**
 * The same code as a PNG. Half block characters need an exact line height to
 * scan, which a chat window or a copied terminal will not give you.
 */
async function writeQrImage(text, sessionId) {
  const file = join(ensureStore(), `${sessionId.slice(0, 8)}.png`);
  try {
    const { default: qrcode } = await import("qrcode");
    await qrcode.toFile(file, text, { width: 640, margin: 2, errorCorrectionLevel: "M" });
    return file;
  } catch (error) {
    process.stderr.write(`could not write the QR image: ${error.message}
`);
    return null;
  }
}

async function printQr(text) {
  try {
    const { default: qrcode } = await import("qrcode-terminal");
    await new Promise((done) => qrcode.generate(text, { small: true }, (art) => {
      process.stdout.write(`${art}\n`);
      done();
    }));
  } catch {
    process.stderr.write("qrcode-terminal is not installed; showing the URL only.\n");
  }
}

// ------------------------------------------------------------------- listen

function receiptUrl(session) {
  const url = new URL(session.say_url);
  url.searchParams.set("kind", "receipt");
  return url.toString();
}

/**
 * Returns a function that tells the phone a message arrived. Fire and forget:
 * the listener never waits for it, and a failure is a line on stderr, never on
 * stdout and never a reason to stop listening.
 */
function makeAcknowledger(session, text) {
  const url = receiptUrl(session);
  const body = Buffer.from(text, "utf8");
  let warnedOldRelay = false;
  return () => {
    fetch(url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${session.agent_token}`,
        "content-type": "text/plain; charset=utf-8",
      },
      body,
      signal: AbortSignal.timeout(ACK_TIMEOUT_MS),
    })
      .then(async (response) => {
        if (!response.ok) {
          process.stderr.write(`ack not sent: HTTP ${response.status}\n`);
          return;
        }
        const reply = await response.json().catch(() => ({}));
        if (reply.kind !== "receipt" && !warnedOldRelay) {
          warnedOldRelay = true;
          process.stderr.write(
            "ack: the relay predates receipts, so the phone read it out as an ordinary answer " +
              "(it can cut a reading short); deploy the Worker to fix that\n",
          );
        }
        if (!reply.delivered) process.stderr.write("ack: no phone connected\n");
      })
      .catch((error) => process.stderr.write(`ack failed: ${error.message}\n`));
  };
}

function cmdListen(args) {
  const session = resolveSession(args.session);
  const acknowledge = args.ack ? makeAcknowledger(session, args.ackText ?? DEFAULT_ACK_TEXT) : null;
  if (acknowledge) process.stderr.write(`ack on: every message is confirmed with "${args.ackText ?? DEFAULT_ACK_TEXT}"\n`);
  let attempt = 0;
  let stopping = false;

  const stop = (code) => {
    stopping = true;
    process.exit(code);
  };
  process.on("SIGINT", () => stop(EXIT_OK));
  process.on("SIGTERM", () => stop(EXIT_OK));

  const open = () => {
    if (stopping) return;
    let socket;
    try {
      socket = new WebSocket(session.agent_ws_url);
    } catch (error) {
      process.stderr.write(`connect failed: ${error.message}\n`);
      return retry();
    }

    let keepalive = null;

    socket.addEventListener("open", () => {
      attempt = 0;
      process.stderr.write(`connected ${new Date().toISOString()}\n`);
      // Not a protocol ping, because a WebSocket client in Node cannot send one.
      // The relay ignores whatever arrives here; the point is that writing to a
      // dead connection eventually surfaces as an error instead of silence.
      keepalive = setInterval(() => {
        try {
          socket.send("keepalive");
        } catch {
          /* the close handler deals with it */
        }
      }, KEEPALIVE_MS);
    });

    socket.addEventListener("message", (event) => {
      const text = typeof event.data === "string" ? event.data : "";
      if (!text) return;
      // The contract: one frame, one line, nothing added. The receipt goes out
      // only once the line is handed to whoever reads stdout, so "Vettem." means
      // it reached the session, not merely this process.
      process.stdout.write(
        `${text.replace(/[\r\n]+/g, " ")}\n`,
        acknowledge ? (error) => (error ? process.stderr.write(`no ack, stdout failed: ${error.message}\n`) : acknowledge()) : undefined,
      );
    });

    socket.addEventListener("error", () => {
      /* the close event carries the outcome */
    });

    socket.addEventListener("close", (event) => {
      clearInterval(keepalive);
      if (stopping) return;
      // 4002: a newer listener connected to the same session and the relay
      // handed the stream to it. That is the normal way to restart the
      // listener, so this one steps aside quietly. The record stays.
      if (event.code === 4002) {
        process.stderr.write("superseded by a newer listener (4002), exiting\n");
        process.exit(EXIT_OK);
      }
      // The other application close codes mean the relay will keep saying no,
      // so retrying would be a polling loop. Exit, but keep the record: only
      // `drop` deletes it.
      if (event.code >= 4000 && event.code <= 4003) {
        process.stderr.write(`session closed by the relay (${event.code}); local record kept\n`);
        process.exit(EXIT_GONE);
      }
      process.stderr.write(`disconnected (${event.code})\n`);
      retry();
    });
  };

  const retry = () => {
    attempt += 1;
    const delay = Math.min(MAX_BACKOFF_MS, 1000 * 2 ** (attempt - 1)) * (0.7 + Math.random() * 0.6);
    process.stderr.write(`reconnecting in ${Math.round(delay)} ms\n`);
    setTimeout(open, delay);
  };

  open();
}

// ---------------------------------------------------------------- say / drop

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

async function cmdSay(args) {
  const session = resolveSession(args.session);
  // Text from the command line, or from stdin when there is none. Passing it on
  // stdin is the safe route on Windows, where argv conversion can mangle
  // non-ASCII characters.
  const text = args.rest.length > 0 ? args.rest.join(" ") : await readStdin();
  if (!text.trim()) fail("Nothing to say.", EXIT_USAGE);

  const response = await fetch(session.say_url, {
    method: "POST",
    headers: {
      authorization: `Bearer ${session.agent_token}`,
      "content-type": "text/plain; charset=utf-8",
    },
    body: Buffer.from(text, "utf8"),
  });
  if (response.status === 404) {
    // Not deleted: the Worker answers 404 for any Durable Object failure too.
    fail("The relay does not know this session (HTTP 404). Local record kept.", EXIT_GONE);
  }
  if (!response.ok) fail(`Relay error: HTTP ${response.status}`, EXIT_GONE);

  const body = await response.json();
  process.stdout.write(body.delivered ? "spoken\n" : "no phone connected, nothing was read out\n");
}

async function cmdDrop(args) {
  const session = resolveSession(args.session);
  const response = await fetch(session.drop_url, {
    method: "POST",
    headers: { authorization: `Bearer ${session.agent_token}` },
  });
  forgetSession(session.session_id);
  process.stdout.write(response.ok ? "session closed\n" : "session was already gone\n");
}

function cmdStatus() {
  const sessions = listSessions();
  if (sessions.length === 0) {
    process.stdout.write("no open session\n");
    return;
  }
  for (const session of sessions) {
    const age = Math.round((Date.now() - (session.created_at || 0)) / 60000);
    process.stdout.write(`${session.session_id}  opened ${age} min ago  ${session.relay_url}\n`);
  }
}

// --------------------------------------------------------------------- main

function parseArgs(command, argv) {
  const args = { session: null, rest: [], ack: false, ackText: null, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--session" || arg === "-s") args.session = argv[++i];
    // Only listen knows these, so the text of a `say` is never eaten by them.
    else if (command === "listen" && arg === "--ack") args.ack = true;
    else if (command === "listen" && arg === "--ack-text") {
      args.ack = true;
      args.ackText = argv[++i] ?? "";
    } else args.rest.push(arg);
  }
  // `say --help` alone is a question, not something to read out; any other
  // `say` text is left alone, whatever it contains.
  const asksHelp = (a) => a === "--help" || a === "-h";
  args.help = command === "say" ? args.rest.length === 1 && asksHelp(args.rest[0]) : args.rest.some(asksHelp);
  return args;
}

const [command, ...rawArgs] = process.argv.slice(2);
const args = parseArgs(command, rawArgs);

// Answered before any session is touched: `listen --help` used to start a
// listener, which took the stream over from the live one.
if (args.help || command === "--help" || command === "-h" || command === "help") {
  process.stdout.write(USAGE);
  process.exit(EXIT_OK);
}
if (args.ack && !(args.ackText ?? DEFAULT_ACK_TEXT).trim()) fail("--ack-text needs a text.", EXIT_USAGE);

switch (command) {
  case "start":
    await cmdStart();
    break;
  case "listen":
    cmdListen(args);
    break;
  case "say":
    await cmdSay(args);
    break;
  case "drop":
    await cmdDrop(args);
    break;
  case "status":
    cmdStatus();
    break;
  default:
    fail(USAGE.trimEnd());
}
