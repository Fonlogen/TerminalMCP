/** A refusal: a decision of the owner, as opposed to something that went wrong. */
export class PolicyError extends Error {
  constructor(message) {
    super(message);
    this.name = 'PolicyError';
  }
}
