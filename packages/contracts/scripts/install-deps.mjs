#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const lock = JSON.parse(readFileSync(path.join(root, "deps.lock.json"), "utf8"));

function run(command, args, options = {}) {
  execFileSync(command, args, { stdio: "inherit", cwd: root, ...options });
}

function ensureDependency(name, spec) {
  const target = path.join(root, spec.path);
  const gitDir = path.join(target, ".git");
  if (existsSync(gitDir)) {
    const head = execFileSync("git", ["-C", target, "rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();
    if (head === spec.commit) {
      process.stdout.write(`ok ${name}@${spec.commit.slice(0, 12)}\n`);
      return;
    }
  }
  rmSync(target, { recursive: true, force: true });
  mkdirSync(path.dirname(target), { recursive: true });
  run("git", ["clone", "--quiet", "--filter=blob:none", "--no-checkout", spec.repository, target], {
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  run("git", ["-C", target, "fetch", "--quiet", "--depth", "1", "origin", spec.commit], {
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  run("git", ["-C", target, "checkout", "--quiet", "FETCH_HEAD"]);
  const head = execFileSync("git", ["-C", target, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();
  if (head !== spec.commit) {
    throw new Error(`${name} resolved to ${head}, expected ${spec.commit}`);
  }
  process.stdout.write(`installed ${name}@${spec.commit.slice(0, 12)} (${spec.tag})\n`);
}

for (const [name, spec] of Object.entries(lock.dependencies)) {
  ensureDependency(name, spec);
}
