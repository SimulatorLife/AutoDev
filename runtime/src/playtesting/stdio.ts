/**
Serve the canonical Incur Playtesting command definitions over stdio.
*/
export async function servePlaytestMcpStdio(cli: { serve(argv?: string[]): Promise<void> }): Promise<void> {
    await cli.serve(["--mcp"]);
}
