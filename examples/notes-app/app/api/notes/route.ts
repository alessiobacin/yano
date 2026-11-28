import { add, list } from "../../../lib/store";

export async function GET() {
  return Response.json(list());
}

export async function POST(req: Request) {
  const { title } = await req.json();
  if (typeof title !== "string" || !title.trim()) return Response.json({ error: "titolo mancante" }, { status: 400 });
  return Response.json(add(title.trim()), { status: 201 });
}
