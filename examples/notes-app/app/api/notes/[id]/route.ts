import { remove } from "../../../../lib/store";

export async function DELETE(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  remove(Number((await params).id));
  return new Response(null, { status: 204 });
}
