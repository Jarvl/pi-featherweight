export interface User {
	first: string;
	last: string;
	nickname?: string;
}

/** The name to show for a user: the nickname if set, otherwise first and last name. */
export function getDisplayName(user: User): string {
	return user.nickname ?? `${user.first} ${user.last}`;
}
