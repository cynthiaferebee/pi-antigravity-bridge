// Background-watch + config unit tests (runs natively under `node --test`).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { AgyTask } from "../src/tasks.ts";
import {
	armBackgroundWatch,
	buildTaskWakeContent,
	looksBackgroundNativeCall,
	rearmPlansFromEntries,
	type BackgroundWatchOptions,
} from "../src/background-watch.ts";
import { loadConfig, saveConfig } from "../src/config.ts";

interface VirtualClock {
	now(): number;
	sleep(ms: number): Promise<void>;
}

function makeClock(): VirtualClock {
	let t = 0;
	return {
		now: () => t,
		sleep(ms: number) {
			t += ms;
			return Promise.resolve();
		},
	};
}

function task(overrides: Partial<AgyTask> = {}): AgyTask {
	return {
		id: 2,
		logPath: "/brain/conv/.system_generated/tasks/task-2.log",
		bytes: 100,
		modifiedMs: 0,
		active: false,
		livenessKnown: true,
		...overrides,
	};
}

type Scanner = () => Promise<AgyTask[]>;
const tick = (): Promise<void> => new Promise<void>((r) => setTimeout(r, 0));

function makeOpts(clock: VirtualClock, scanner: Scanner, wake: (content: string) => void): BackgroundWatchOptions {
	return {
		conversationId: "conv-1",
		conversationDir: "/brain/conv",
		turnStartMs: -60_000,
		listTasks: scanner,
		tail: async (logPath) => `tail of ${logPath}`,
		sendWake: wake,
		log: () => {},
		sleep: clock.sleep,
		now: clock.now,
	};
}

test("looksBackgroundNativeCall matches the WaitMsBeforeAsync shape", () => {
	assert.equal(looksBackgroundNativeCall({ CommandLine: "sleep 45", WaitMsBeforeAsync: 500 }), true);
	assert.equal(looksBackgroundNativeCall({ CommandLine: "sleep 45", WaitMsBeforeAsync: 0 }), false);
	assert.equal(looksBackgroundNativeCall({ CommandLine: "sleep 45" }), false);
	assert.equal(looksBackgroundNativeCall({ WaitMsBeforeAsync: "500" }), false);
	assert.equal(looksBackgroundNativeCall({}), false);
});

test("watcher wakes once after the quiet window for a live task and stops", async () => {
	const clock = makeClock();
	const wakes: string[] = [];
	const settles: Array<{ outcome: string; taskIds: number[] }> = [];
	let polls = 0;
	const scanner: Scanner = async () => {
		polls += 1;
		return [task({ active: polls <= 1, bytes: 100, modifiedMs: 0 })];
	};
	const watch = armBackgroundWatch({
		...makeOpts(clock, scanner, (c) => wakes.push(c)),
		onSettle: (r) => settles.push(r),
	});
	for (let i = 0; i < 12 && !watch.stopped; i++) {
		await clock.sleep(5_000);
	}
	await tick();
	assert.equal(watch.stopped, true);
	assert.equal(wakes.length, 1);
	assert.match(wakes[0]!, /no writer observed/);
	assert.match(wakes[0]!, /task-2/);
	assert.deepEqual(settles, [{ outcome: "settled", taskIds: [2] }]);
});

test("watcher ignores logs already inactive at arm time (in-turn finished or killed) and settles silently", async () => {
	const clock = makeClock();
	const wakes: string[] = [];
	const settles: Array<{ outcome: string; taskIds: number[] }> = [];
	const scanner: Scanner = async () => [task({ id: 5, active: false, livenessKnown: true, bytes: 420, modifiedMs: 0 })];
	const watch = armBackgroundWatch({
		...makeOpts(clock, scanner, (c) => wakes.push(c)),
		onSettle: (r) => settles.push(r),
	});
	for (let i = 0; i < 20 && !watch.stopped; i++) {
		await clock.sleep(5_000);
	}
	await tick();
	assert.equal(watch.stopped, true);
	assert.equal(wakes.length, 0);
	assert.deepEqual(settles, [{ outcome: "spurious", taskIds: [] }]);
});

test("watcher reports only the live task when mixed with an already-finished in-turn task", async () => {
	const clock = makeClock();
	const wakes: string[] = [];
	const settles: Array<{ outcome: string; taskIds: number[] }> = [];
	let polls = 0;
	const scanner: Scanner = async () => {
		polls += 1;
		return [
			task({ id: 1, logPath: "/brain/conv/.system_generated/tasks/task-1.log", active: false, livenessKnown: true, bytes: 50, modifiedMs: 0 }),
			task({ id: 2, logPath: "/brain/conv/.system_generated/tasks/task-2.log", active: polls <= 1, livenessKnown: true, bytes: 100, modifiedMs: 0 }),
		];
	};
	const watch = armBackgroundWatch({
		...makeOpts(clock, scanner, (c) => wakes.push(c)),
		onSettle: (r) => settles.push(r),
	});
	for (let i = 0; i < 15 && !watch.stopped; i++) {
		await clock.sleep(5_000);
	}
	await tick();
	assert.equal(watch.stopped, true);
	assert.equal(wakes.length, 1);
	assert.doesNotMatch(wakes[0]!, /task-1/);
	assert.match(wakes[0]!, /task-2/);
	assert.deepEqual(settles, [{ outcome: "settled", taskIds: [2] }]);
});

test("initially-idle task that later grows promotes into tracked and wakes on settle", async () => {
	const clock = makeClock();
	const wakes: string[] = [];
	let polls = 0;
	const scanner: Scanner = async () => {
		polls += 1;
		return [task({ id: 3, active: false, livenessKnown: true, bytes: polls === 1 ? 100 : 250, modifiedMs: 0 })];
	};
	const watch = armBackgroundWatch(makeOpts(clock, scanner, (c) => wakes.push(c)));
	for (let i = 0; i < 20 && !watch.stopped; i++) {
		await clock.sleep(5_000);
	}
	await tick();
	assert.equal(watch.stopped, true);
	assert.equal(wakes.length, 1);
	assert.match(wakes[0]!, /task-3/);
});

test("first-poll scan error does not bypass already-idle detection on first successful poll", async () => {
	const clock = makeClock();
	const wakes: string[] = [];
	let polls = 0;
	const scanner: Scanner = async () => {
		polls += 1;
		if (polls === 1) throw new Error("transient readdir failure");
		return [task({ id: 4, active: false, livenessKnown: true, bytes: 100, modifiedMs: 0 })];
	};
	const watch = armBackgroundWatch(makeOpts(clock, scanner, (c) => wakes.push(c)));
	for (let i = 0; i < 20 && !watch.stopped; i++) {
		await clock.sleep(5_000);
	}
	await tick();
	assert.equal(watch.stopped, true);
	assert.equal(wakes.length, 0);
});

test("watcher never says finished; wording is liveness-only", () => {
	const content = buildTaskWakeContent([{ id: 7, logPath: "/t/task-7.log", tailText: "done" }], "settled", 42);
	assert.doesNotMatch(content, /\bfinished\b/i);
	assert.match(content, /no writer observed/);
	assert.match(content, /UNTRUSTED/);
});

test("watcher caps and wakes with gave-up wording", async () => {
	const clock = makeClock();
	const wakes: string[] = [];
	const scanner: Scanner = async () => [task({ active: true })];
	const watch = armBackgroundWatch({ ...makeOpts(clock, scanner, (c) => wakes.push(c)), capMs: 60_000 });
	for (let i = 0; i < 40 && !watch.stopped; i++) {
		await clock.sleep(5_000);
	}
	await tick();
	assert.equal(watch.stopped, true);
	assert.equal(wakes.length, 1);
	assert.match(wakes[0]!, /gave up|stopped watching/);
	assert.match(wakes[0]!, /UNTRUSTED/);
});

test("spurious arm with no task logs settles silently without waking", async () => {
	const clock = makeClock();
	const wakes: string[] = [];
	const settles: Array<{ outcome: string; taskIds: number[] }> = [];
	const scanner: Scanner = async () => [];
	const watch = armBackgroundWatch({
		...makeOpts(clock, scanner, (c) => wakes.push(c)),
		onSettle: (r) => settles.push(r),
	});
	for (let i = 0; i < 12 && !watch.stopped; i++) {
		await clock.sleep(5_000);
	}
	assert.equal(watch.stopped, true);
	assert.equal(wakes.length, 0);
	assert.deepEqual(settles, [{ outcome: "spurious", taskIds: [] }]);
});

test("a task log appearing mid-watch joins the tracked set", async () => {
	const clock = makeClock();
	const wakes: string[] = [];
	let polls = 0;
	const scanner: Scanner = async () => {
		polls += 1;
		return polls < 3 ? [] : [task({ id: 9, active: false, bytes: 5, modifiedMs: 0 })];
	};
	const watch = armBackgroundWatch(makeOpts(clock, scanner, (c) => wakes.push(c)));
	for (let i = 0; i < 20 && !watch.stopped; i++) {
		await clock.sleep(5_000);
	}
	await tick();
	assert.equal(watch.stopped, true);
	assert.equal(wakes.length, 1);
	assert.match(wakes[0]!, /task-9/);
});

test("stop() mid-flight wakes nobody", async () => {
	const clock = makeClock();
	const wakes: string[] = [];
	const scanner: Scanner = async () => [task({ active: true })];
	const watch = armBackgroundWatch(makeOpts(clock, scanner, (c) => wakes.push(c)));
	watch.stop();
	watch.stop();
	await clock.sleep(100_000);
	assert.equal(watch.stopped, true);
	assert.equal(wakes.length, 0);
});

test("a growing log never settles on liveness-unknown alone; cap catches it", async () => {
	const clock = makeClock();
	const wakes: string[] = [];
	let polls = 0;
	const scanner: Scanner = async () => {
		polls += 1;
		return [task({ active: false, livenessKnown: false, bytes: polls * 10, modifiedMs: 0 })];
	};
	const watch = armBackgroundWatch({ ...makeOpts(clock, scanner, (c) => wakes.push(c)), capMs: 45_000 });
	for (let i = 0; i < 20 && !watch.stopped; i++) {
		await clock.sleep(5_000);
	}
	await tick();
	assert.equal(watch.stopped, true);
	assert.equal(wakes.length, 1);
	assert.match(wakes[0]!, /gave up|stopped watching/);
});

test("rearmPlansFromEntries plans only armed-without-settled records", () => {
	const plans = rearmPlansFromEntries([
		{ customType: "agy-background-watch", data: { kind: "armed", conversationId: "c1", turnStartMs: 10, armedAt: 100 } },
		{ customType: "agy-background-watch", data: { kind: "settled", conversationId: "c1", armedAt: 100, settledAt: 200, taskIds: [2] } },
		{ customType: "agy-background-watch", data: { kind: "armed", conversationId: "c2", turnStartMs: 20, armedAt: 300 } },
		{ customType: "unrelated", data: { kind: "armed", conversationId: "c3", turnStartMs: 30, armedAt: 400 } },
	]);
	assert.deepEqual(plans, [{ conversationId: "c2", turnStartMs: 20, armedAt: 300 }]);
});

test("config backgroundWatch defaults true, parses bool/string/env, and persists via saveConfig", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-cfg-test-"));
	const cfgFile = path.join(dir, "config.json");
	const prevEnv = process.env.AGY_BACKGROUND_WATCH;
	try {
		delete process.env.AGY_BACKGROUND_WATCH;
		assert.equal(loadConfig(cfgFile).backgroundWatch, true);

		saveConfig({ backgroundWatch: false }, cfgFile);
		assert.equal(loadConfig(cfgFile).backgroundWatch, false);

		// Env overrides file in both directions
		process.env.AGY_BACKGROUND_WATCH = "1";
		assert.equal(loadConfig(cfgFile).backgroundWatch, true);

		saveConfig({ backgroundWatch: true }, cfgFile);
		process.env.AGY_BACKGROUND_WATCH = "0";
		assert.equal(loadConfig(cfgFile).backgroundWatch, false);
		process.env.AGY_BACKGROUND_WATCH = "off";
		assert.equal(loadConfig(cfgFile).backgroundWatch, false);

		// String booleans in JSON file ("false", "off") must not silently evaluate as true
		delete process.env.AGY_BACKGROUND_WATCH;
		fs.writeFileSync(cfgFile, JSON.stringify({ backgroundWatch: "false" }));
		assert.equal(loadConfig(cfgFile).backgroundWatch, false);
		fs.writeFileSync(cfgFile, JSON.stringify({ backgroundWatch: "off" }));
		assert.equal(loadConfig(cfgFile).backgroundWatch, false);
		fs.writeFileSync(cfgFile, JSON.stringify({ backgroundWatch: "on" }));
		assert.equal(loadConfig(cfgFile).backgroundWatch, true);
	} finally {
		if (prevEnv === undefined) delete process.env.AGY_BACKGROUND_WATCH;
		else process.env.AGY_BACKGROUND_WATCH = prevEnv;
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
