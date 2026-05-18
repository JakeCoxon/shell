import { createWriteStream, createReadStream } from "node:fs";
import readline from "node:readline";

const uiOut = createWriteStream("", { fd: 3 });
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
  title: "Deploying to staging",
});

await Bun.sleep(800);

emit({
  type: "input_request",
  id: "confirm",
  label: "Type 'yes' to confirm staging deploy",
  password: false,
});

const confirm = await waitForResponse("confirm");

emit({
  type: "log",
  message: `Confirmed: ${confirm}`,
});

for (let i = 0; i <= 10; i++) {
  emit({
    type: "progress",
    value: i / 10,
    label: "Rolling out staging",
  });

  await Bun.sleep(180);
}

emit({
  type: "done",
  exitCode: 0,
});
