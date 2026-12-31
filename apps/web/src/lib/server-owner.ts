import { createContext, useContext } from "react";

/**
 * Whether the signed-in person owns this server. Some things work for the owner only, such as
 * running a bot directly on the server's own computer. True until the answer is known.
 */
export const ServerOwnerContext = createContext(true);

export const useServerOwner = () => useContext(ServerOwnerContext);
