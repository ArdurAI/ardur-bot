import { useEffect, useState } from "react";
import { hasBoard } from "./has-board";

/**
 * Whether this phone acts for the owner of the server; the board asks the same. Some things work
 * for the owner only, such as running a bot on the server's own computer. True until known.
 */
export function useServerOwner() {
  const [owner, setOwner] = useState(true);
  useEffect(() => {
    let active = true;
    void hasBoard().then((value) => {
      if (active) setOwner(value);
    });
    return () => {
      active = false;
    };
  }, []);
  return owner;
}
