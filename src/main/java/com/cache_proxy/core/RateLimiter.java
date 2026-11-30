package com.cache_proxy.core;

import com.cache_proxy.dtos.responses.RateLimiterResponse;

import java.time.Clock;
import java.time.Duration;
import java.util.HashMap;
import java.util.Map;
import java.util.Objects;

public class RateLimiter {
    private final Clock clock;
    private final int maxRequests;
    private final long windowSize;
    private final Map<String,ClientState> clientStateMap = new HashMap<>();
    private long rejected;

    public RateLimiter(Clock clock, int maxRequests, Duration windowSize){
        if (maxRequests < 1) throw new IllegalArgumentException("max requests must be at least 1");
        if (windowSize == null || windowSize.toMillis() <= 0)
            throw new IllegalArgumentException("window size must be at least 1 ms");
        Objects.requireNonNull(clock);
        this.clock = clock;
        this.maxRequests = maxRequests;
        this.windowSize = windowSize.toMillis();
    }

    /**
     * Fixed-window check for one client.
     * <ul>
     *   <li>No state, or window elapsed: start a new window, count this request, allow.</li>
     *   <li>Window open and count below the limit: count this request, allow.</li>
     *   <li>Window open and limit reached: reject with the seconds left until the window ends.</li>
     * </ul>
     */
    public synchronized RateLimiterResponse tryAcquire(String clientId) {
        long now = clock.millis();
        ClientState state = clientStateMap.get(clientId);

        if (state == null || now >= state.windowStart + windowSize) {
            clientStateMap.put(clientId, new ClientState(now, 1));
            return new RateLimiterResponse(true, 0);
        }

        if (state.requestsCount < maxRequests) {
            state.requestsCount++;
            return new RateLimiterResponse(true, 0);
        }

        long remainingMillis = state.windowStart + windowSize - now;
        rejected++;
        return new RateLimiterResponse(false, Math.ceilDiv(remainingMillis, 1000)); //default division is round down
    }

    public synchronized long stats(){
        return rejected;
    }

    private static class ClientState{
        long windowStart ;
        int requestsCount;

        public ClientState(long windowStart,int requestsCount){
            this.windowStart = windowStart;
            this.requestsCount = requestsCount;
        }
    }
}
