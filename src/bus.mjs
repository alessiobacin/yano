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

export function connect(options = {}) {
  const client = mqtt.connect(BROKER, { reconnectPeriod: 2000, ...credentials(), ...options });
  client.send = (topic, msg, opts = {}) => client.publishAsync(topic, JSON.stringify(msg), { qos: 1, ...opts });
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
    const timer = setTimeout(() => done(reject, new Error("il motore yano non risponde: è avviato? (yano up)")), timeoutMs);
    client.on("message", onMessage);
    client.send(T.engine, { ...msg, reqId }).catch((e) => done(reject, e));
  });
}
