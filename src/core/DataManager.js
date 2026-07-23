/**
 * DataManager — thin wrappers over ApiClient methods that build positional
 * URLs (callstack, registers, page, memory, events) for caller convenience.
 *
 * Caching is now owned by ApiClient: every repeated identical request is
 * served from its read-through cache and surfaces as "[cache hit]" in the
 * request log. DataManager itself does not cache — pass-through only.
 */
export default class DataManager {
  constructor(apiClient) {
    this.apiClient = apiClient;
  }

  // Build positional URL fragments used by the position-aware endpoints.
  _positionParts(time, threadId, position) {
    const parts = [];
    if (position?.major != null) {
      parts.push(`major=${encodeURIComponent(position.major)}`);
      parts.push(`minor=${encodeURIComponent(position.minor ?? 0)}`);
    } else if (time != null) {
      parts.push(`time=${encodeURIComponent(time)}`);
    }
    if (threadId != null) {
      parts.push(`thread_id=${encodeURIComponent(threadId)}`);
      parts.push(`threadId=${encodeURIComponent(threadId)}`);
    }
    return parts;
  }

  async fetchMemory(start = '0x0', end = '0xFFFFFFFFFFFFFFFF') {
    return this.apiClient.getMemory({ start, end });
  }

  async fetchEvents(startTime = 0, endTime = 10000, type = null) {
    return this.apiClient.getEvents({ startTime, endTime, type });
  }

  async fetchCallStack(_time, threadId = null, position = null) {
    return this.apiClient.getCallstack({
      major: position?.major,
      minor: position?.minor,
      threadId,
    });
  }

  async fetchRegisters(_time, threadId = null, position = null) {
    return this.apiClient.getRegisters({
      major: position?.major,
      minor: position?.minor,
      threadId,
    });
  }

  async fetchPage(_time, threadId = null, position = null, address = null) {
    return this.apiClient.getPage({
      major: position?.major,
      minor: position?.minor,
      threadId,
      address,
    });
  }

  /**
   * Back-compat alias. The cache lives in ApiClient now; clearing it
   * there invalidates everything including any DataManager-mediated reads.
   */
  clearCache() {
    this.apiClient?.clearCache?.();
  }
}