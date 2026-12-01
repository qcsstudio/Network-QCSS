/** Count strings that cover each required, disjoint character class. */
export function countCharacterPasswords(length: number, poolSize: number, classSizes: number[], avoidAdjacent: boolean) {
  let count = 0n;
  for (let mask = 0; mask < 2 ** classSizes.length; mask += 1) {
    let alphabet = poolSize;
    let sign = 1n;
    for (let index = 0; index < classSizes.length; index += 1) {
      if (mask & (1 << index)) {
        alphabet -= classSizes[index];
        sign = -sign;
      }
    }
    if (alphabet === 0) continue;
    const choices = avoidAdjacent
      ? BigInt(alphabet) * BigInt(alphabet - 1) ** BigInt(length - 1)
      : BigInt(alphabet) ** BigInt(length);
    count += sign * choices;
  }
  return count;
}

/** Conservative lower bound after excluding repeated digits and three specific runs. */
export function pinEntropyLowerBound(length: number) {
  const acceptedFraction = 1 - (length - 2) / 100 - (3 * (length - 3)) / 10_000;
  return length * Math.log2(10) + Math.log2(acceptedFraction);
}
