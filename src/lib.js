export const isSupportedPlatform = () =>
	process.platform === "linux" && process.arch === "x64";
