#!/bin/bash
# SeeWhy LIVE - Smoke Test Script
# Validates deployment health and basic functionality

set -e

# ==================== CONFIGURATION ====================

API_URL="${API_URL:-http://localhost:5000}"
FRONTEND_URL="${FRONTEND_URL:-http://localhost}"
TIMEOUT=10

# Colors
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
CYAN='\033[0;36m'
NC='\033[0m'

# Test counters
PASSED=0
FAILED=0
WARNINGS=0

# ==================== FUNCTIONS ====================

print_header() {
    echo -e "${CYAN}"
    echo "╔══════════════════════════════════════════════════════════════╗"
    echo "║                                                              ║"
    echo "║              SeeWhy LIVE - Smoke Tests                       ║"
    echo "║                                                              ║"
    echo "╚══════════════════════════════════════════════════════════════╝"
    echo -e "${NC}"
}

test_pass() {
    echo -e "${GREEN}✓ PASS${NC}: $1"
    ((PASSED++))
}

test_fail() {
    echo -e "${RED}✗ FAIL${NC}: $1"
    ((FAILED++))
}

test_warn() {
    echo -e "${YELLOW}⚠ WARN${NC}: $1"
    ((WARNINGS++))
}

test_skip() {
    echo -e "${BLUE}○ SKIP${NC}: $1"
}

# HTTP request helper
http_request() {
    local method="$1"
    local url="$2"
    local data="$3"
    local expected_status="${4:-200}"

    local response
    local status

    if [ -n "$data" ]; then
        response=$(curl -s -w "\n%{http_code}" -X "$method" \
            -H "Content-Type: application/json" \
            -d "$data" \
            --max-time "$TIMEOUT" \
            "$url" 2>/dev/null) || return 1
    else
        response=$(curl -s -w "\n%{http_code}" -X "$method" \
            --max-time "$TIMEOUT" \
            "$url" 2>/dev/null) || return 1
    fi

    status=$(echo "$response" | tail -n1)
    body=$(echo "$response" | sed '$d')

    if [ "$status" = "$expected_status" ]; then
        echo "$body"
        return 0
    else
        echo "Expected $expected_status, got $status"
        return 1
    fi
}

# ==================== TEST SUITES ====================

test_health_endpoints() {
    echo -e "\n${BLUE}━━━ Health Endpoints ━━━${NC}"

    # Backend health
    if http_request GET "$API_URL/health" "" 200 > /dev/null; then
        test_pass "Backend health endpoint"
    else
        test_fail "Backend health endpoint ($API_URL/health)"
    fi

    # Backend readiness
    if http_request GET "$API_URL/ready" "" 200 > /dev/null; then
        test_pass "Backend readiness endpoint"
    else
        test_fail "Backend readiness endpoint"
    fi

    # Frontend health (if nginx is configured)
    if curl -s --max-time "$TIMEOUT" "$FRONTEND_URL/health" > /dev/null 2>&1; then
        test_pass "Frontend health endpoint"
    else
        test_warn "Frontend health endpoint (might be expected if nginx not configured)"
    fi
}

test_api_endpoints() {
    echo -e "\n${BLUE}━━━ API Endpoints ━━━${NC}"

    # Live streams endpoint
    if response=$(http_request GET "$API_URL/api/streams/live" "" 200); then
        if echo "$response" | grep -q '"streams"'; then
            test_pass "GET /api/streams/live"
        else
            test_fail "GET /api/streams/live - invalid response format"
        fi
    else
        test_fail "GET /api/streams/live"
    fi

    # Registration validation (should fail with invalid data)
    if http_request POST "$API_URL/api/auth/register" '{"invalid":"data"}' 400 > /dev/null; then
        test_pass "POST /api/auth/register validation"
    else
        test_warn "POST /api/auth/register validation"
    fi

    # 404 handling
    if http_request GET "$API_URL/api/nonexistent" "" 404 > /dev/null; then
        test_pass "404 handling"
    else
        test_fail "404 handling"
    fi
}

test_auth_flow() {
    echo -e "\n${BLUE}━━━ Authentication Flow ━━━${NC}"

    local TEST_USER="testuser_$(date +%s)"
    local TEST_EMAIL="test_$(date +%s)@example.com"
    local TEST_PASSWORD="TestPassword123!"

    # Register
    local register_response
    register_response=$(http_request POST "$API_URL/api/auth/register" \
        "{\"username\":\"$TEST_USER\",\"email\":\"$TEST_EMAIL\",\"password\":\"$TEST_PASSWORD\"}" 201)

    if [ $? -eq 0 ]; then
        test_pass "User registration"

        # Extract token
        local token
        token=$(echo "$register_response" | grep -o '"token":"[^"]*"' | cut -d'"' -f4)

        if [ -n "$token" ]; then
            test_pass "Token received"

            # Test authenticated endpoint
            local me_response
            me_response=$(curl -s -w "\n%{http_code}" \
                -H "Authorization: Bearer $token" \
                --max-time "$TIMEOUT" \
                "$API_URL/api/auth/me")

            local me_status=$(echo "$me_response" | tail -n1)
            if [ "$me_status" = "200" ]; then
                test_pass "Authenticated request (GET /api/auth/me)"
            else
                test_fail "Authenticated request"
            fi
        else
            test_fail "Token extraction"
        fi
    else
        test_fail "User registration"
    fi

    # Login with registered user
    local login_response
    login_response=$(http_request POST "$API_URL/api/auth/login" \
        "{\"email\":\"$TEST_EMAIL\",\"password\":\"$TEST_PASSWORD\"}" 200)

    if [ $? -eq 0 ]; then
        test_pass "User login"
    else
        test_fail "User login"
    fi

    # Invalid login
    if http_request POST "$API_URL/api/auth/login" \
        '{"email":"nonexistent@example.com","password":"wrong"}' 401 > /dev/null; then
        test_pass "Invalid login rejected"
    else
        test_fail "Invalid login rejection"
    fi
}

test_database_connectivity() {
    echo -e "\n${BLUE}━━━ Database Connectivity ━━━${NC}"

    # Check health endpoint for DB status
    local health_response
    health_response=$(http_request GET "$API_URL/health" "" 200)

    if echo "$health_response" | grep -q '"mongodb":"connected"'; then
        test_pass "MongoDB connected"
    else
        test_fail "MongoDB connection"
    fi

    if echo "$health_response" | grep -q '"redis":"connected"'; then
        test_pass "Redis connected"
    else
        test_warn "Redis connection (optional)"
    fi
}

test_websocket() {
    echo -e "\n${BLUE}━━━ WebSocket Connectivity ━━━${NC}"

    # Check if socket.io endpoint responds
    local ws_response
    ws_response=$(curl -s --max-time "$TIMEOUT" \
        "$API_URL/socket.io/?EIO=4&transport=polling" 2>/dev/null)

    if echo "$ws_response" | grep -q '"sid"'; then
        test_pass "WebSocket endpoint (Socket.IO polling)"
    else
        test_fail "WebSocket endpoint"
    fi
}

test_rate_limiting() {
    echo -e "\n${BLUE}━━━ Rate Limiting ━━━${NC}"

    # Make many rapid requests
    local rate_limited=false
    for i in {1..15}; do
        response=$(curl -s -w "%{http_code}" -o /dev/null \
            --max-time 2 \
            "$API_URL/api/auth/login" \
            -X POST \
            -H "Content-Type: application/json" \
            -d '{"email":"test@test.com","password":"test"}')
        if [ "$response" = "429" ]; then
            rate_limited=true
            break
        fi
    done

    if [ "$rate_limited" = true ]; then
        test_pass "Rate limiting active"
    else
        test_warn "Rate limiting not triggered (may need more requests)"
    fi
}

test_cors() {
    echo -e "\n${BLUE}━━━ CORS Configuration ━━━${NC}"

    # Test CORS headers
    local cors_response
    cors_response=$(curl -s -I \
        -H "Origin: http://example.com" \
        --max-time "$TIMEOUT" \
        "$API_URL/api/streams/live" 2>/dev/null)

    if echo "$cors_response" | grep -qi "access-control-allow"; then
        test_pass "CORS headers present"
    else
        test_warn "CORS headers not detected"
    fi
}

test_security_headers() {
    echo -e "\n${BLUE}━━━ Security Headers ━━━${NC}"

    local headers
    headers=$(curl -s -I --max-time "$TIMEOUT" "$API_URL/health" 2>/dev/null)

    # Check for security headers
    if echo "$headers" | grep -qi "x-content-type-options"; then
        test_pass "X-Content-Type-Options header"
    else
        test_warn "X-Content-Type-Options header missing"
    fi

    if echo "$headers" | grep -qi "x-frame-options\|content-security-policy"; then
        test_pass "Frame protection headers"
    else
        test_warn "Frame protection headers missing"
    fi
}

test_metrics() {
    echo -e "\n${BLUE}━━━ Metrics Endpoint ━━━${NC}"

    local metrics_response
    metrics_response=$(curl -s --max-time "$TIMEOUT" "$API_URL/metrics" 2>/dev/null)

    if echo "$metrics_response" | grep -q "seewhy_"; then
        test_pass "Prometheus metrics available"
    else
        test_warn "Prometheus metrics not available"
    fi
}

# ==================== MAIN ====================

main() {
    print_header

    echo "Testing against:"
    echo "  • API:      $API_URL"
    echo "  • Frontend: $FRONTEND_URL"
    echo "  • Timeout:  ${TIMEOUT}s"

    # Wait for services to be ready
    echo -e "\n${CYAN}Waiting for services...${NC}"
    for i in {1..30}; do
        if curl -s --max-time 2 "$API_URL/health" > /dev/null 2>&1; then
            echo "Services ready!"
            break
        fi
        if [ $i -eq 30 ]; then
            echo -e "${RED}Services not ready after 30 seconds${NC}"
            exit 1
        fi
        sleep 1
        echo -n "."
    done

    # Run test suites
    test_health_endpoints
    test_database_connectivity
    test_api_endpoints
    test_auth_flow
    test_websocket
    test_rate_limiting
    test_cors
    test_security_headers
    test_metrics

    # Summary
    echo -e "\n${CYAN}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${NC}"
    echo -e "${CYAN}                         SUMMARY                              ${NC}"
    echo -e "${CYAN}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${NC}"
    echo ""
    echo -e "  ${GREEN}Passed:${NC}   $PASSED"
    echo -e "  ${RED}Failed:${NC}   $FAILED"
    echo -e "  ${YELLOW}Warnings:${NC} $WARNINGS"
    echo ""

    if [ $FAILED -eq 0 ]; then
        echo -e "${GREEN}╔══════════════════════════════════════════════════════════════╗${NC}"
        echo -e "${GREEN}║               All critical tests passed!                     ║${NC}"
        echo -e "${GREEN}╚══════════════════════════════════════════════════════════════╝${NC}"
        exit 0
    else
        echo -e "${RED}╔══════════════════════════════════════════════════════════════╗${NC}"
        echo -e "${RED}║               Some tests failed - review above               ║${NC}"
        echo -e "${RED}╚══════════════════════════════════════════════════════════════╝${NC}"
        exit 1
    fi
}

main "$@"
