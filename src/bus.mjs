import mqtt from "mqtt";
import { randomUUID } from "node:crypto";
import { BROKER } from "./config.mjs";
import { readSecrets } from "./secrets.mjs";

// Gli agenti in un container vivono sotto yano/teams/<team>: il broker non li lascia uscire di lì.
export const TOPICS = process.env.YANO_TOPICS || "yano";
export const teamTopics = (team) => `yano/teams/${team}`;

export const T = {
  engine: `${TOPICS}/engine/inbox`,
  inbox: (agent, root = TOPICS) => `${root}/agents/${agent}/inbox`,
  presence: (agent, root = TOPICS) => `${root}/agents/${agent}/presence`,
  activity: (agent, root = TOPICS) => `${root}/agents/${agent}/activity`,
  reply: (id, root = TOPICS) => `${root}/replies/${id}`,
};

function credentials() {
  if (process.env.YANO_MQTT_USER) return { username: process.env.YANO_MQTT_USER, password: process.env.YANO_MQTT_PASSWORD };
  const host = readSecrets()?.host;
  return host ? { username: "yano", password: host } : {};
}

// Il broker (mosquitto 2.1) butta fuori il client che manda un pacchetto sopra ~1,5 MB ("oversize packet") e mqtt.js
// rimanda lo stesso pacchetto a ogni riconnessione: il motore restava in loop per ore (21/12, un brief da > 2 MB al qa).
// Prima di spedire si accorcia la stringa più lunga del messaggio, tenendo testa e coda.
export const MAX_PACKET_BYTES = 900_000;
const bytes = (s) => Buffer.byteLength(s);
function longestString(v, path = [], best = { len: 0, path: null }) {
  if (typeof v === "string") { if (v.length > best.len) { best.len = v.length; best.path = path; } }
  else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) longestString(x, [...path, k], best);
  return best;
}
export function fitMessage(msg, max = MAX_PACKET_BYTES) {
  let json = JSON.stringify(msg);
  if (bytes(json) <= max) return { json, cut: 0 };
  const before = bytes(json);
  let copy = structuredClone(msg);
  for (let i = 0; i < 40 && bytes(json) > max; i++) {
    const { len, path } = longestString(copy);
    if (!path) break;
    const excess = bytes(json) - max;
    const keep = Math.max(200, len - Math.ceil(excess * 1.2) - 200);
    let holder = copy;
    for (const k of path.slice(0, -1)) holder = holder[k];
    const key = path.at(-1);
    const text = holder[key];
    const head = Math.ceil(keep * 0.7);
    holder[key] = `${text.slice(0, head)}\n[... accorciato: ${len - keep} caratteri tolti per il limite del broker ...]\n${text.slice(len - (keep - head))}`;
    json = JSON.stringify(copy);
  }
  if (bytes(json) > max) json = JSON.stringify({ type: msg?.type ?? "troncato", truncated: true, note: "messaggio troppo grande per il broker" });
  return { json, cut: before - bytes(json) };
}

export function connect(options = {}) {
  const client = mqtt.connect(BROKER, { reconnectPeriod: 2000, ...credentials(), ...options });
  client.send = (topic, msg, opts = {}) => {
    const { json, cut } = fitMessage(msg);
    if (cut) console.log(`${new Date().toISOString()} mqtt: message for ${topic} shortened by ${cut} bytes (broker limit)`);
    return client.publishAsync(topic, json, { qos: 1, ...opts });
  };
  return client;
}

// Richiesta al motore con risposta. Usata da CLI e agenti.
export async function request(client, msg, timeoutMs = 60_000) {
  const reqId = randomUUID();
  const topic = T.reply(reqId);
  await client.subscribeAsync(topic, { qos: 1 });
  return new Promise((resolve, reject) => {
    const done = (fn, v) => {
      clearTimeout(timer);
      client.off("message", onMessage);
      client.unsubscribe(topic);
      fn(v);
    };
    const onMessage = (t, payload) => t === topic && done(resolve, JSON.parse(payload));
    const timer = setTimeout(() => done(reject, new Error("the yano engine does not answer: is it started? (yano up)")), timeoutMs);
    client.on("message", onMessage);
    client.send(T.engine, { ...msg, reqId }).catch((e) => done(reject, e));
  });
}
