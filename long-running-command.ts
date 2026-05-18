const steps = 120;
const stepDelayMs = 1500;
console.log("starting long process simulation");

for (let i = 0; i <= steps; i++) {
  const pct = i / steps;
  console.log(`progress ${Math.round(pct * 100)}% (batch ${i}/${steps})`);

  if (i % 2 === 0) {
    console.log(`checkpoint ${i}: synced ${i * 25} records`);
  }

  if (i % 3 === 0) {
    console.log(`stdout: heartbeat at step ${i}`);
  }

  if (i > 0 && i % 8 === 0) {
    console.error(`stderr: retrying transient issue at step ${i}`);
  }

  await Bun.sleep(stepDelayMs);
}

console.log("simulation complete");

export {};
