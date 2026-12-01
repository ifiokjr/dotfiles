import { expect, test } from "bun:test";
import {
	loginShellFromDscl,
	loginShellFromGetent,
} from "../commands/doctor.ts";

test("loginShellFromDscl parses macOS UserShell output", () => {
	expect(loginShellFromDscl("UserShell: /run/current-system/sw/bin/nu\n")).toBe(
		"/run/current-system/sw/bin/nu",
	);
	expect(loginShellFromDscl("UserShell: /bin/zsh\n")).toBe("/bin/zsh");
	expect(loginShellFromDscl("")).toBe("");
});

test("loginShellFromGetent parses the passwd shell field", () => {
	expect(
		loginShellFromGetent("minione:x:501:20::/Users/minione:/bin/bash"),
	).toBe("/bin/bash");
	expect(
		loginShellFromGetent(
			"minione:x:501:20::/Users/minione:/run/current-system/sw/bin/nu\n",
		),
	).toBe("/run/current-system/sw/bin/nu");
	expect(loginShellFromGetent("")).toBe("");
});
