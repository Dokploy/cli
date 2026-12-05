import chalk from "chalk";
import type { Command } from "commander";
import {
	getConfigPath,
	getRequestedProfile,
	readConfigFile,
	writeConfigFile,
} from "../client.js";
import { color, isInteractive, symbols } from "../ui/style.js";

function die(message: string): never {
	console.error(chalk.red(message));
	process.exit(1);
}

function names(profiles: object): string {
	const list = Object.keys(profiles);
	return list.length ? list.join(", ") : "none";
}

export function registerProfilesCommand(program: Command) {
	const group = program
		.command("profiles")
		.description("Manage saved server profiles");

	group
		.command("list")
		.description("List saved profiles (tokens are never shown)")
		.option("--json", "Output raw JSON")
		.action((opts: { json?: boolean }) => {
			const { current, profiles } = readConfigFile();
			const rows = Object.entries(profiles).map(([name, p]) => ({
				name,
				url: p.url,
				current: name === current,
			}));
			if (opts.json) {
				console.log(JSON.stringify(rows, null, 2));
				return;
			}
			if (rows.length === 0) {
				console.log(
					"No profiles saved. Run: dokploy auth --url <server-url> --token <api-key> --profile <name>",
				);
				return;
			}
			for (const r of rows) {
				const mark = r.current ? "*" : " ";
				const line = `${mark} ${r.name}  ${r.url}`;
				console.log(isInteractive() && r.current ? color.strong(line) : line);
			}
		});

	group
		.command("use <name>")
		.description("Set the profile used by default")
		.action((name: string) => {
			const config = readConfigFile();
			if (!Object.hasOwn(config.profiles, name)) {
				die(
					`Profile '${name}' not found. Available profiles: ${names(config.profiles)}.`,
				);
			}
			config.current = name;
			writeConfigFile(config);
			console.log(
				`${color.success(symbols.success)} Now using profile '${name}'.`,
			);
		});

	group
		.command("current")
		.description("Show the profile in effect")
		.action(() => {
			const requested = getRequestedProfile();
			const envToken =
				process.env.DOKPLOY_API_KEY ?? process.env.DOKPLOY_AUTH_TOKEN;
			if (!requested && envToken && process.env.DOKPLOY_URL) {
				console.log(
					`(environment)  ${process.env.DOKPLOY_URL}  - DOKPLOY_URL and API key are set, saved profiles are ignored`,
				);
				return;
			}
			const { current, profiles } = readConfigFile();
			const name = requested ?? current;
			if (!name) {
				die(
					"No profile is active. Run: dokploy auth --url <server-url> --token <api-key> --profile <name>",
				);
			}
			if (!Object.hasOwn(profiles, name)) {
				die(
					`Profile '${name}' not found. Available profiles: ${names(profiles)}.`,
				);
			}
			console.log(`${name}  ${profiles[name].url}`);
		});

	group
		.command("remove <name>")
		.description("Delete a saved profile")
		.action((name: string) => {
			const config = readConfigFile();
			if (!Object.hasOwn(config.profiles, name)) {
				die(
					`Profile '${name}' not found. Available profiles: ${names(config.profiles)}.`,
				);
			}
			delete config.profiles[name];
			if (config.current === name) config.current = undefined;
			writeConfigFile(config);
			console.log(
				`${color.success(symbols.success)} Removed profile '${name}' from ${getConfigPath()}.`,
			);
		});
}
