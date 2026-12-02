// Applied to concurrent, unequal versions after the core checks the common
// base. The values can be immutable chunk manifests or exact bytes.
export function keepBoth<T>(_base: T, mine: T, theirs: T) {
    return { value: mine, hunks: [{ mine, theirs }] };
}
