/** One compound read, including its body, must not leave the UI pending forever. */
export async function fetchPermissionRows(load, timeoutMs = 15_000) {
  const controller = new AbortController();
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error('Permission content request timed out');
      reject(error);
      controller.abort(error);
    }, timeoutMs);
  });
  try {
    return await Promise.race([deadline, (async () => {
      let value;
      try { value = await load(controller.signal); }
      catch (error) {
        if ([401, 403, 404].includes(error?.statusCode ?? error?.status)) {
          throw Object.assign(new Error('Permission content is unavailable'), { permissionUnavailable: false });
        }
        if (error?.statusCode || error?.status) throw Object.assign(new Error('Permission content is unavailable', { cause: error }), { permissionUnavailable: true });
        throw error;
      }
      if (!Array.isArray(value?.d?.results)) throw new Error('Permission content is invalid');
      return value.d.results;
    })()]);
  } finally {
    clearTimeout(timer);
  }
}
