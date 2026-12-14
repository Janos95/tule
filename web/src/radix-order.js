// Unsigned integer keys. Preserve the incoming order of equal keys, both
// for simultaneous lifetime events and for coincident triangle centroids.
export function radixOrder(keys, order, maximum, bits = 12) {
  const buckets = 1 << bits,
    mask = buckets - 1;
  const offsets = new Uint32Array(buckets);
  let scratch = new Uint32Array(order.length);
  for (let shift = 0; shift < 32 && maximum >>> shift; shift += bits) {
    offsets.fill(0);
    for (let i = 0; i < keys.length; i++) offsets[(keys[i] >>> shift) & mask]++;
    for (let j = 0, sum = 0; j < buckets; j++) {
      const count = offsets[j];
      offsets[j] = sum;
      sum += count;
    }
    for (let i = 0; i < order.length; i++) {
      const id = order[i];
      scratch[offsets[(keys[id] >>> shift) & mask]++] = id;
    }
    [order, scratch] = [scratch, order];
  }
  return order;
}

// Interleave ten bits from each dimension. Sorting by spatial locality
// makes it possible to split a large parent without rescanning its faces.
function interleave(x) {
  x = (x | (x << 16)) & 0x030000ff;
  x = (x | (x << 8)) & 0x0300f00f;
  x = (x | (x << 4)) & 0x030c30c3;
  return (x | (x << 2)) & 0x09249249;
}
export function spatialOrder(points, order) {
  let x = Infinity,
    y = x,
    z = x,
    X = -x,
    Y = -x,
    Z = -x;
  for (let i = 0; i < points.length; i += 3) {
    x = Math.min(x, points[i]);
    y = Math.min(y, points[i + 1]);
    z = Math.min(z, points[i + 2]);
    X = Math.max(X, points[i]);
    Y = Math.max(Y, points[i + 1]);
    Z = Math.max(Z, points[i + 2]);
  }
  const sx = 1023 / (X - x || 1),
    sy = 1023 / (Y - y || 1),
    sz = 1023 / (Z - z || 1);
  const bits = new Uint32Array(order.length);
  for (let i = 0; i < bits.length; i++) {
    const j = i * 3;
    bits[i] =
      interleave((points[j] - x) * sx) |
      (interleave((points[j + 1] - y) * sy) << 1) |
      (interleave((points[j + 2] - z) * sz) << 2);
  }
  const sorted = radixOrder(bits, order, 0x3fffffff, 10);
  order.set(sorted);
  // An odd number of passes leaves sorted IDs in the scratch buffer.
  // Reuse that storage for the sorted keys needed by the binary splits.
  for (let i = 0; i < order.length; i++) sorted[i] = bits[order[i]];
  return sorted;
}
