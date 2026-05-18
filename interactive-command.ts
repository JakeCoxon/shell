import { createWriteStream, createReadStream } from "node:fs";
import readline from "node:readline";

// fd3 = protocol OUT to shell
const uiOut = createWriteStream("", { fd: 3 });

// fd4 = protocol IN from shell
const uiIn = createReadStream("", { fd: 4 });

function emit(event: unknown) {
  uiOut.write(JSON.stringify(event) + "\n");
}

const rl = readline.createInterface({
  input: uiIn,
  crlfDelay: Infinity,
});

function waitForResponse(id: string): Promise<string> {
  return new Promise((resolve) => {
    rl.on("line", (line) => {
      const msg = JSON.parse(line);

      if (msg.type === "response" && msg.id === id) {
        resolve(msg.value);
      }
    });
  });
}

emit({
  type: "start",
  title: "Deploying application",
});

await Bun.sleep(1000);

emit({
  type: "input_request",
  id: "apiKey",
  label: "Enter production API key",
  placeholder: "sk_live_...",
  password: true,
});

const apiKey = await waitForResponse("apiKey");

emit({
  type: "log",
  message: `Received API key (${apiKey.length} chars)`,
});

for (let i = 0; i <= 10; i++) {
  emit({
    type: "progress",
    value: i / 10,
    label: "Uploading build",
  });

  await Bun.sleep(200);
}

emit({
  type: "done",
  exitCode: 0,
});