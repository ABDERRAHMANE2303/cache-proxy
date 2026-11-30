package com.cache_proxy.exceptions.custom;

public class RequestsLimitExceededException extends RuntimeException {
    private final long tryAfter;
    public RequestsLimitExceededException(long tryAfter) {
        this.tryAfter = tryAfter;
    }

    public long getRetryAfterSeconds() {
        return tryAfter;
    }
}
