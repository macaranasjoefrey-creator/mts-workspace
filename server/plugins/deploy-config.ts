import { checkDeployConfig } from "../../scripts/deploy-config.mjs";

/** Refuse to start a release whose configuration is incomplete. */
export default function deployConfigPlugin() {
  const { problems, warnings } = checkDeployConfig(process.env);
  for (const warning of warnings) console.warn(`[config] ${warning}.`);
  if (problems.length === 0) return;
  for (const problem of problems) console.error(`[config] ${problem}.`);
  process.exit(78); // EX_CONFIG: systemd does not restart on it (see deploy/systemd)
}
