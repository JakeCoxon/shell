export type CommandTemplate = {
  id: string;
  name: string;
  description: string;
  script: string;
};

/** Premade commands users can run inside a workspace */
export const COMMANDS: CommandTemplate[] = [
  {
    id: "deploy-production",
    name: "deploy-production",
    description: "Deploy to production (API key)",
    script: "interactive-command.ts",
  },
  {
    id: "deploy-staging",
    name: "deploy-staging",
    description: "Deploy to staging (confirm)",
    script: "staging-command.ts",
  },
  {
    id: "build",
    name: "build",
    description: "Compile and typecheck",
    script: "demo-command.ts",
  },
  {
    id: "simulate-long-run",
    name: "simulate-long-run",
    description: "Long running simulation with periodic logs",
    script: "long-running-command.ts",
  },
];

export function commandById(id: string) {
  return COMMANDS.find((c) => c.id === id);
}
