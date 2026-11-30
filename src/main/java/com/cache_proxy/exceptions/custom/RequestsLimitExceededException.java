package com.cache_proxy.exceptions.custom;

public class RequestsLimitExceededException extends RuntimeException {
    private final long retryAfterSeconds;
    public RequestsLimitExceededException(long retryAfterSeconds) {
        this.retryAfterSeconds = retryAfterSeconds;
    }

    public long getRetryAfterSeconds() {
        return retryAfterSeconds;
    }
}
