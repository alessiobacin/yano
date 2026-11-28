"use client";
import { useEffect, useState } from "react";

type Note = { id: number; title: string; done: boolean };

export default function Page() {
  const [notes, setNotes] = useState<Note[]>([]);
  const [title, setTitle] = useState("");
  const load = () => fetch("/api/notes").then((r) => r.json()).then(setNotes);
  useEffect(() => { load(); }, []);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    await fetch("/api/notes", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: title }) });
    setTitle("");
    load();
  }

  async function del(id: number) {
    await fetch(`/api/notes/${id}`, { method: "DELETE" });
    load();
  }

  return (
    <main>
      <h1>Note</h1>
      <form onSubmit={submit}>
        <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Nuova nota" />
        <button>Aggiungi</button>
      </form>
      <ul>
        {notes.map((n) => (
          <li key={n.id}>{n.title} <button onClick={() => del(n.id)}>Elimina</button></li>
        ))}
      </ul>
    </main>
  );
}
