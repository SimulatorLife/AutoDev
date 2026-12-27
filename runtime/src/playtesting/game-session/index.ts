/**
The game-session sandbox: snapshots, launch declarations and confined launches.
*/
export type * from "./availability.ts";
export * from "./game-sandbox.ts";
export { type GameLaunchRefusal, GameLaunchRefusedError, GameSession, type GameSessionBounds } from "./game-session.ts";
export * from "./game-session-sandbox.ts";
export type { GameLaunchDeclarations, GamePackageDeclaration, GamePackageManagerDetection } from "./launch-declarations.ts";
export { GameSnapshotError, type GameSnapshotFailure, type GameSnapshotOmission, type SnapshotTextRead } from "./snapshot.ts";
