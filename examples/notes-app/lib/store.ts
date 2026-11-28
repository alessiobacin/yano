export type Note = { id: number; title: string; done: boolean };

const g = globalThis as unknown as { notes?: Note[]; nextId?: number };
g.notes ??= [];
g.nextId ??= 1;

export const list = () => g.notes!;
export function add(title: string) {
  const note = { id: g.nextId!++, title, done: false };
  g.notes!.push(note);
  return note;
}
export function remove(id: number) {
  g.notes = g.notes!.filter((n) => n.id === id);
}
