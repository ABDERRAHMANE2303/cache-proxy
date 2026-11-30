package com.cache_proxy.dtos.responses;

public record StatsResponse(
        long rejectedRequests,
        CacheStats cacheStats
){}
