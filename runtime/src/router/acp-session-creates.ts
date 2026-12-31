/**
Whether a worker may still hold the ACP session of one ID, judged from its
create and close answers.

Creates and closes of one ID can overlap, and their answers can arrive in
either order. The worker numbers them in the order they settled, so a close
accounts for every create settled before it and for none after. A create that
ends without an answer has no number: only a close sent afterwards settles it.
*/
export class AcpSessionCreates {
    private pending = 0;
    private latestClose = 0;
    private latestSession = 0;
    private unanswered = 0;
    private unansweredClosed = 0;

    begin(): void {
        this.pending++;
    }

    /**
  Count one create's outcome, once: the number of an answer that may have left
  a session, or null when there was none.
  */
    settle(outcome: { readonly hasMadeNothing: true } | { readonly hasMadeNothing: false; readonly settlement: number | null }): void {
        this.pending--;
        if (outcome.hasMadeNothing) return;
        if (outcome.settlement === null) this.unanswered++;
        else this.latestSession = Math.max(this.latestSession, outcome.settlement);
    }

    /**
  What a close sent now can account for besides the numbered creates.
  */
    beginClose(): number {
        return this.unanswered;
    }

    settleClose(settlement: number, unansweredBefore: number): void {
        this.latestClose = Math.max(this.latestClose, settlement);
        this.unansweredClosed = Math.max(this.unansweredClosed, unansweredBefore);
    }

    /**
  Every create is accounted for and none of them left a session.
  */
    get hasNoSession(): boolean {
        return this.pending === 0 && this.latestSession <= this.latestClose && this.unanswered === this.unansweredClosed;
    }
}
