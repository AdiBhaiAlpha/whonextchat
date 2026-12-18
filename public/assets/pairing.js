// Deterministic 1-to-1 pairing from a presence member list.
// Pure function shared by the browser client and the Node tests: sort the
// client ids, pair consecutive ids (0,1), (2,3), ... and let the lower id of
// each pair be the initiator. Every client computing over the same presence
// snapshot reaches the same pairing, so no server-side match state is needed.
(function (root) {
  'use strict';
  function computePairs(clientIds) {
    var ids = Array.from(new Set((clientIds || []).filter(Boolean))).sort();
    var pairs = [];
    for (var i = 0; i + 1 < ids.length; i += 2) {
      pairs.push({ a: ids[i], b: ids[i + 1], initiator: ids[i] });
    }
    return pairs;
  }
  var api = { computePairs: computePairs };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.WNCore = api;
})(typeof window !== 'undefined' ? window : this);
