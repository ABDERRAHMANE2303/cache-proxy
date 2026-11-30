package com.cache_proxy.dtos.responses;

public record RateLimiterResponse(
        boolean allowed,
        long retryAfterSeconds
)
{}