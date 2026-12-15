// Prove dichiarate nei test: il rapporto lo simula il motore, non l'agente.
export const planProofs = (task, skip = []) =>
  task.playbook.steps
    .filter((s) => !s.type && s.kind !== "gate" && !s.allowSkip && task.steps[s.id] && !skip.includes(s.id))
    .map((s) => ({ step: s.id, command: "node -e process.exit(0)", expected: "exit 0: i test passano" }));

export const approveProofs = (engine, task, skip = []) => {
  for (const proof of planProofs(task, skip)) {
    if (task.steps[proof.step].status !== "waiting_proof") continue;
    const r = engine.proofResult(task, proof.step, { report: { ...proof, status: "passed", exitCode: 0, durationMs: 1, output: "ok 1\n" } });
    if (!r.ok) throw new Error(r.error);
  }
};

// Per i test del motore che consegnano il piano via bus, senza avere l'oggetto task a portata di mano.
export const playbookProofs = (playbook, skip = []) =>
  playbook.steps
    .filter((s) => !s.type && s.kind !== "gate" && !s.allowSkip && !skip.includes(s.id))
    .map((s) => ({ step: s.id, command: "node -e process.exit(0)", expected: "exit 0: i test passano" }));
