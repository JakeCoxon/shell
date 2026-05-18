import { createWriteStream } from "node:fs";

const ui = createWriteStream("", { fd: 3 });

function emit(event: unknown) {
  ui.write(JSON.stringify(event) + "\n");
}

emit({ type: "start", title: "Building project" });

for (let i = 0; i <= 10; i++) {
  emit({
    type: "progress",
    label: "Compiling TypeScript",
    value: i / 10,
  });

  console.log(`normal stdout line ${i}`);

  await Bun.sleep(250);
}

emit({
  type: "diagnostic",
  severity: "error",
  file: "src/typecheck.ts",
  line: 214,
  message: "Cannot assign Unknown to Scheme<T>",
});

emit({ type: "done", exitCode: 0 });

ui.end();