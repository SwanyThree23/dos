#!/bin/bash
# SeeWhy LIVE - Master Production Deployment Script
# Usage: ./deploy-master.sh [docker|kubernetes|vps]

set -e

# ==================== CONFIGURATION ====================

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(dirname "$SCRIPT_DIR")"

# Colors
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
CYAN='\033[0;36m'
NC='\033[0m'

# Deployment mode
MODE=${1:-docker}

# ==================== FUNCTIONS ====================

print_banner() {
    echo -e "${CYAN}"
    echo "╔══════════════════════════════════════════════════════════════╗"
    echo "║                                                              ║"
    echo "║              SeeWhy LIVE - Production Deployment             ║"
    echo "║                                                              ║"
    echo "╚══════════════════════════════════════════════════════════════╝"
    echo -e "${NC}"
}

log_info() {
    echo -e "${BLUE}[INFO]${NC} $1"
}

log_success() {
    echo -e "${GREEN}[SUCCESS]${NC} $1"
}

log_warning() {
    echo -e "${YELLOW}[WARNING]${NC} $1"
}

log_error() {
    echo -e "${RED}[ERROR]${NC} $1"
}

check_prereqs() {
    log_info "Checking prerequisites..."
    
    local missing=()
    
    if ! command -v node &> /dev/null; then
        missing+=("node")
    fi
    
    if ! command -v npm &> /dev/null; then
        missing+=("npm")
    fi
    
    if [ "$MODE" == "docker" ] || [ "$MODE" == "kubernetes" ]; then
        if ! command -v docker &> /dev/null; then
            missing+=("docker")
        fi
        
        if [ "$MODE" == "docker" ]; then
            if ! command -v docker-compose &> /dev/null && ! docker compose version &> /dev/null; then
                missing+=("docker-compose")
            fi
        fi
        
        if [ "$MODE" == "kubernetes" ]; then
            if ! command -v kubectl &> /dev/null; then
                missing+=("kubectl")
            fi
        fi
    fi
    
    if [ ${#missing[@]} -ne 0 ]; then
        log_error "Missing required tools: ${missing[*]}"
        echo "Please install the missing tools and try again."
        exit 1
    fi
    
    log_success "All prerequisites satisfied"
}

setup_env() {
    log_info "Setting up environment..."
    
    cd "$PROJECT_ROOT/backend"
    
    if [ ! -f .env ]; then
        if [ -f .env.template ]; then
            cp .env.template .env
            log_success "Created .env from template"
            
            # Generate JWT secret if not set
            if grep -q "JWT_SECRET=your-super-secret" .env; then
                JWT_SECRET=$(openssl rand -hex 32 2>/dev/null || node -e "console.log(require('crypto').randomBytes(32).toString('hex'))")
                sed -i.bak "s/JWT_SECRET=your-super-secret.*/JWT_SECRET=$JWT_SECRET/" .env
                rm -f .env.bak
                log_success "Generated JWT secret"
            fi
            
            log_warning "Please edit backend/.env and add your API keys before continuing"
            read -p "Press Enter when ready..."
        else
            log_error ".env.template not found"
            exit 1
        fi
    else
        log_success ".env file exists"
    fi
    
    cd "$PROJECT_ROOT"
}

install_deps() {
    log_info "Installing dependencies..."
    
    cd "$PROJECT_ROOT/backend"
    npm ci --production=false
    log_success "Backend dependencies installed"
    
    cd "$PROJECT_ROOT/frontend"
    npm ci
    log_success "Frontend dependencies installed"
    
    cd "$PROJECT_ROOT"
}

build_frontend() {
    log_info "Building frontend..."
    
    cd "$PROJECT_ROOT/frontend"
    npm run build
    log_success "Frontend built successfully"
    
    cd "$PROJECT_ROOT"
}

deploy_docker() {
    log_info "Deploying with Docker Compose..."
    
    cd "$PROJECT_ROOT/infrastructure"
    
    # Build images
    log_info "Building Docker images..."
    docker compose -f docker-compose.production.yml build
    
    # Start services
    log_info "Starting services..."
    docker compose -f docker-compose.production.yml up -d
    
    # Wait for services to be healthy
    log_info "Waiting for services to be healthy..."
    sleep 10
    
    # Check status
    docker compose -f docker-compose.production.yml ps
    
    log_success "Docker deployment complete!"
    echo ""
    echo "Access your platform:"
    echo "  • Frontend:   http://localhost"
    echo "  • API:        http://localhost:5000"
    echo "  • Grafana:    http://localhost:3001 (admin/admin)"
    echo "  • Prometheus: http://localhost:9090"
    echo ""
    echo "View logs: docker compose -f infrastructure/docker-compose.production.yml logs -f"
}

deploy_kubernetes() {
    log_info "Deploying to Kubernetes..."
    
    cd "$PROJECT_ROOT/infrastructure"
    
    # Create namespace
    kubectl create namespace seewhy-prod --dry-run=client -o yaml | kubectl apply -f -
    
    # Create secrets from .env
    log_info "Creating secrets..."
    kubectl create secret generic app-secrets \
        --from-env-file="$PROJECT_ROOT/backend/.env" \
        --namespace=seewhy-prod \
        --dry-run=client -o yaml | kubectl apply -f -
    
    # Apply Kubernetes manifests
    if [ -f kubernetes-production.yml ]; then
        kubectl apply -f kubernetes-production.yml
    else
        log_warning "kubernetes-production.yml not found, skipping"
    fi
    
    # Wait for deployments
    log_info "Waiting for deployments to be ready..."
    kubectl wait --for=condition=available --timeout=300s \
        deployment --all -n seewhy-prod || true
    
    # Show status
    kubectl get all -n seewhy-prod
    
    log_success "Kubernetes deployment complete!"
    echo ""
    echo "Get service URL:"
    echo "  kubectl get ingress -n seewhy-prod"
}

deploy_vps() {
    log_info "Deploying to VPS..."
    
    # Detect package manager
    if command -v apt-get &> /dev/null; then
        PKG_MGR="apt"
    elif command -v yum &> /dev/null; then
        PKG_MGR="yum"
    else
        log_error "Unsupported package manager"
        exit 1
    fi
    
    # Install system dependencies
    log_info "Installing system dependencies..."
    if [ "$PKG_MGR" == "apt" ]; then
        sudo apt update
        sudo apt install -y nginx certbot python3-certbot-nginx
    else
        sudo yum install -y nginx certbot python3-certbot-nginx
    fi
    
    # Install PM2 globally
    if ! command -v pm2 &> /dev/null; then
        sudo npm install -g pm2
    fi
    
    # Build frontend
    build_frontend
    
    # Copy frontend to nginx
    sudo mkdir -p /var/www/seewhy
    sudo cp -r "$PROJECT_ROOT/frontend/dist/"* /var/www/seewhy/
    
    # Start backend with PM2
    cd "$PROJECT_ROOT/backend"
    pm2 delete seewhy-api 2>/dev/null || true
    pm2 start server.js --name seewhy-api -i max
    pm2 save
    pm2 startup
    
    # Configure NGINX
    sudo cp "$PROJECT_ROOT/infrastructure/nginx-production.conf" /etc/nginx/sites-available/seewhy
    sudo ln -sf /etc/nginx/sites-available/seewhy /etc/nginx/sites-enabled/
    sudo nginx -t && sudo systemctl reload nginx
    
    # Configure firewall
    if command -v ufw &> /dev/null; then
        sudo ufw allow 22,80,443/tcp
        sudo ufw --force enable
    fi
    
    log_success "VPS deployment complete!"
    echo ""
    echo "Next steps:"
    echo "  1. Point your domain to this server's IP"
    echo "  2. Run: sudo certbot --nginx -d yourdomain.com"
    echo "  3. Access: https://yourdomain.com"
}

run_smoke_tests() {
    log_info "Running smoke tests..."
    
    if [ -f "$SCRIPT_DIR/smoke-test.sh" ]; then
        chmod +x "$SCRIPT_DIR/smoke-test.sh"
        "$SCRIPT_DIR/smoke-test.sh" || log_warning "Some smoke tests failed"
    else
        log_warning "smoke-test.sh not found, skipping"
    fi
}

# ==================== MAIN ====================

main() {
    print_banner
    
    echo "Deployment mode: $MODE"
    echo "Project root: $PROJECT_ROOT"
    echo ""
    
    check_prereqs
    setup_env
    
    case $MODE in
        docker)
            deploy_docker
            ;;
        kubernetes|k8s)
            deploy_kubernetes
            ;;
        vps|baremetal)
            install_deps
            deploy_vps
            ;;
        *)
            log_error "Invalid mode: $MODE"
            echo "Usage: ./deploy-master.sh [docker|kubernetes|vps]"
            exit 1
            ;;
    esac
    
    echo ""
    log_success "SeeWhy LIVE deployment complete!"
    
    # Optionally run smoke tests
    if [ "${RUN_TESTS:-true}" == "true" ]; then
        echo ""
        run_smoke_tests
    fi
}

main "$@"
