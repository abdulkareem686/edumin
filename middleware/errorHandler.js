// Global error handler.
//
// Distinguishes a temporary loss of the database (DNS blip, reset socket,
// connect timeout) from a genuine application failure:
//   - transient database errors -> 503 + Retry-After + a short retry message
//   - other 5xx                 -> 500 with a generic message (details logged)
//   - 4xx                       -> the original message
// Internal details never reach the browser; they are logged with the stack.
const { isTransientDbError } = require('../config/db');

const TRANSIENT_MESSAGE =
    'The school database could not be reached just now. ' +
    'Please try again in a few seconds.';

function globalErrorHandler(err, req, res, next) {
    const transientDatabaseError = isTransientDbError(err);

    console.error('Global error handler:', {
        message: err && err.message,
        code: err && err.code,
        transientDatabaseError,
        stack: err && err.stack
    });

    if (res.headersSent) {
        return next(err);
    }

    const status = transientDatabaseError
        ? 503
        : ((err && err.status) || 500);

    if (req.path && req.path.startsWith('/api/')) {
        return res.status(status).json({
            success: false,
            error: transientDatabaseError
                ? 'The school database is temporarily unavailable. Please try again in a few seconds.'
                : ((err && err.message) || 'Server error')
        });
    }

    if (transientDatabaseError) {
        res.set('Retry-After', '5');

        return res.status(503).render('error', {
            message: 'Service Temporarily Unavailable',
            error: { status: 503, message: TRANSIENT_MESSAGE }
        });
    }

    return res.status(status).render('error', {
        message: status === 503 ? 'Server Busy' : 'Something Went Wrong',
        error: {
            status,
            message: status >= 500
                ? 'An unexpected error occurred. Please try again.'
                : ((err && err.message) || 'An unexpected error occurred.')
        }
    });
}

module.exports = globalErrorHandler;
module.exports.TRANSIENT_MESSAGE = TRANSIENT_MESSAGE;
