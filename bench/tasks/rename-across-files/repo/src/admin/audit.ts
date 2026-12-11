import { getUserName, type User } from "../user.ts";

export function auditLine(user: User, action: string): string {
	return `[audit] ${getUserName(user)} ${action}`;
}

export function auditLines(users: User[], action: string): string[] {
	return users.map((u) => `[audit] ${getUserName(u)} ${action}`);
}
