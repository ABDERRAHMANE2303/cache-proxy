# cache-proxy

A Spring Boot caching reverse proxy with a hand-written LRU + TTL cache and a rate limiter.

<div align="center">

![spec](https://img.shields.io/badge/spec-v1.0-blue?style=flat) ![Java](https://img.shields.io/badge/Java-21-ED8B00?style=flat&logo=openjdk&logoColor=white) ![Spring Boot](https://img.shields.io/badge/Spring%20Boot-3.5-6DB33F?style=flat&logo=spring&logoColor=white) ![JUnit](https://img.shields.io/badge/JUnit-5-25A162?style=flat&logo=junit5&logoColor=white) ![k6](https://img.shields.io/badge/k6-load%20testing-7D64FF?style=flat&logo=k6&logoColor=white) ![Docker](https://img.shields.io/badge/Docker-packaging-2496ED?style=flat&logo=docker&logoColor=white)

</div>

---

## Overview

cache-proxy sits in front of a single configurable upstream HTTP API. It forwards `GET` requests, stores successful responses in a bounded in-memory cache, limits how often each client can call it, and reports hit, miss and eviction statistics.

The core is domain-agnostic: it knows nothing about what the upstream API means, so pointing it at another API is a configuration change, not a code change.

---
## Goal

This is a practice project to build the pieces behind tools like Redis and nginx by hand, and to understand them rather than just use them:

- an LRU cache with time-based expiry (TTL), with O(1) operations
- a per-client rate limiter
- thread safety under concurrent load
- measured impact: load tests with and without the proxy

No caching or rate-limiting libraries are used. Both are written from scratch.

---
## Architecture

![cache-proxy flow](docs/architecture.png)

A request passes the rate limiter and reaches the proxy controller, which asks the cache. A `hit` is returned immediately. On a `miss`, the service calls the upstream and caches successful (`200`) responses.

---
## Getting started

### Prerequisites
- Java 21
- An HTTP upstream API

The project includes the Maven wrapper, so a separate Maven installation is optional.

### Running locally

Set `cache-proxy.upstream.base-url` in `src/main/resources/application.yaml` to the base URL of your upstream, then start the proxy:

```bash
./mvnw spring-boot:run
```

To build and run the packaged application instead:

```bash
./mvnw clean package
java -jar target/cache-proxy-0.0.1-SNAPSHOT.jar
```

The proxy listens on port `8081` by default.

### Configuration

in `application.yaml`:

```yaml
cache-proxy:
  upstream:
    base-url: http://localhost:8000
    connection-timeout: 2s
    read-timeout: 5s
  cache:
    capacity: 1000
    ttl: 60s
  rate-limiter:
    window-size: 60s
    max-requests: 100
```

| Parameter | Description | Default |
| --- | --- | --- |
| `upstream.base-url` | Base URL of the upstream API | Required |
| `upstream.connection-timeout` | Maximum time to establish an upstream connection | `2s` |
| `upstream.read-timeout` | Maximum time to wait for an upstream response | `5s` |
| `cache.capacity` | Maximum number of cached responses | `1000` |
| `cache.ttl` | How long a cached response remains valid | `60s` |
| `rate-limiter.max-requests` | Requests allowed per client per window | `100` |
| `rate-limiter.window-size` | Rate-limit window length | `60s` |

### Example: cache miss and hit

The proxy forwards `/proxy/{path}?{query}` to the same path and query on the configured upstream. For example, if the upstream provides `/catalog/items?category=books`, send the request twice:

```bash
curl -i "http://localhost:8081/proxy/catalog/items?category=books"
curl -i "http://localhost:8081/proxy/catalog/items?category=books"
```

Both responses contain the upstream status, content type, and body. The first is fetched from the upstream:

```http
HTTP/1.1 200
Content-Type: application/json
X-Cache: MISS

{"items":[{"id":1,"name":"Example book"}]}
```

The second is served from the cache:

```http
HTTP/1.1 200
Content-Type: application/json
X-Cache: HIT

{"items":[{"id":1,"name":"Example book"}]}
```

The JSON body is illustrative; the actual response depends on the configured upstream and requested route.

---
## Core system design

### Request lifecycle

![Request lifecycle](docs/request_lifecycle.png)

- The rate limiter runs before the cache; rejected requests return `429` with `Retry-After`.
- Cache hits return immediately. Misses call the upstream; only `200` responses are cached.

### LRU cache

![LRU cache internals](docs/cache.png)

- A `HashMap` points to nodes in a doubly linked list ordered from least to most recently used.
- Lookup, insertion, and eviction are O(1). Access and updates refresh recency; updates reset TTL.
- Expiry is `lazy`: expired entries are removed on lookup or when selected for eviction. 
- `Synchronized` operations serialize cache access and protect from race conditions.

### Rate limiter

![Rate limiter internals](docs/RateLimiter.png)

- Uses a `fixed window` per client IP, tracking the window start and request count; excess requests receive `429` and `Retry-After`.
- `Synchronized` checks enforce the limit. Fixed windows can allow bursts at window boundaries. 

