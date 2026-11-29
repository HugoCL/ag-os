export function stdioTransport(input, output) {
  const lines = [];
  const waiting = [];
  let failure = null;
  let buffer = "";

  const fail = (error) => {
    failure ??= error;
    for (const { reject } of waiting.splice(0)) reject(failure);
  };
  input.setEncoding("utf8");
  input.on("data", (chunk) => {
    buffer += chunk;
    let at;
    while ((at = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, at);
      buffer = buffer.slice(at + 1);
      const next = waiting.shift();
      if (next) next.resolve(line);
      else lines.push(line);
    }
  });
  input.on("end", () => fail(new Error("stdio closed")));
  input.on("error", fail);

  return {
    send: (message) => void output.write(`${message}\n`),
    receive: () => {
      if (lines.length > 0) return Promise.resolve(lines.shift());
      if (failure) return Promise.reject(failure);
      return new Promise((resolve, reject) => waiting.push({ resolve, reject }));
    },
    abort: () => {},
  };
}
