const SENTENCES = {
  "image-missing":
    "The chosen computer does not have the Ardur computer image yet. Nothing was changed. Pull the image there, then try again. Test it in Settings, Computers to see which image it needs.",
  "download-failed":
    "The Ardur computer image could not be downloaded. Nothing was changed. Check the network, or build the image on the server with `pnpm build:computers`, then try again.",
  "image-not-set":
    "The chosen cluster needs its own computer image. Nothing was changed. Set it under Advanced on the cluster's connection in Settings, Computers, then try again.",
  unreachable:
    "The chosen computer did not answer. Nothing was changed. Test it in Settings, Computers, then try again.",
};

/** The chosen computer cannot take the bot yet. Thrown before the current one is touched. */
export class ComputerDestinationError extends Error {
  constructor(reason: keyof typeof SENTENCES, options?: ErrorOptions) {
    super(SENTENCES[reason], options);
    this.name = "ComputerDestinationError";
  }
}
