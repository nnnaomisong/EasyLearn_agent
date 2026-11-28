type VersionedInputs = { settings: object };
type RecordSnapshot<T extends VersionedInputs> = {
	revision: number;
	inputs: T;
	draft?: { version: string };
	printOmissions: number[];
	gapsAccepted: boolean;
};

export function reconcileInputs<T extends VersionedInputs>(local: T, previous: T, next: T): T {
	// Merge at control granularity. A local column edit must not prevent an
	// incoming font change from being shown alongside the new preview.
	const merge = <V extends object>(current: V, before: V, incoming: V): V => {
		const merged = { ...incoming };
		for (const key of Object.keys(current) as (keyof V)[]) {
			if (JSON.stringify(current[key]) !== JSON.stringify(before[key])) merged[key] = current[key];
		}
		return merged;
	};
	return { ...merge(local, previous, next), settings: merge(local.settings, previous.settings, next.settings) };
}

export function reconcileOmissions<T extends VersionedInputs>(
	local: number[], previous: RecordSnapshot<T>, next: RecordSnapshot<T>,
) {
	return previous.draft?.version === next.draft?.version
		&& JSON.stringify(local) !== JSON.stringify(previous.printOmissions) ? local : next.printOmissions;
}
