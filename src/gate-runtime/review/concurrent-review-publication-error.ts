export class ConcurrentReviewPublicationError extends Error {
    constructor() {
        super('Review artifact read snapshot was invalidated by a concurrent review publication.');
    }
}
