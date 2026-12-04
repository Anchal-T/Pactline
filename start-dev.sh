#!/usr/bin/env bash
# Quick-start script for Pactline development

set -e

echo "🚀 Starting Pactline Development Environment"
echo ""

# Check if .env exists
if [ ! -f ".env" ]; then
    echo "⚠️  No .env file found. Creating from .env.example..."
    cp .env.example .env
    echo "✅ Created .env file"
    echo "⚠️  Please edit .env and add your OPENAI_API_KEY"
    echo ""
    read -p "Continue anyway? (y/n) " -n 1 -r
    echo
    if [[ ! $REPLY =~ ^[Yy]$ ]]; then
        echo "Exiting. Please configure .env first."
        exit 1
    fi
fi

# Check if pnpm is installed
if ! command -v pnpm &> /dev/null; then
    echo "❌ pnpm not found. Please install it first:"
    echo "   npm install -g pnpm"
    exit 1
fi

# Check if Docker is running
if docker info &> /dev/null; then
    DOCKER_RUNNING=true
else
    DOCKER_RUNNING=false
    echo "⚠️  Docker not running. Will skip PostgreSQL container."
fi

echo ""
echo "📦 Installing dependencies..."
pnpm install

echo ""
if [ "$DOCKER_RUNNING" = true ]; then
    echo "🐘 Starting PostgreSQL..."
    docker compose -f docker-compose.dev.yml up -d postgres
    
    echo "⏳ Waiting for PostgreSQL to be ready..."
    for i in {1..30}; do
        if docker exec pactline-postgres pg_isready -U pactline &> /dev/null; then
            echo "✅ PostgreSQL is ready"
            break
        fi
        sleep 1
    done
    
    echo ""
    echo "🗄️  Running database migrations..."
    export DATABASE_URL="postgresql://pactline:pactline_dev@localhost:5432/pactline?sslmode=disable"
    export DATABASE_URL_UNPOOLED="$DATABASE_URL"
    pnpm --filter @pactline/db db:migrate
    
    echo ""
    echo "🌱 Seeding database..."
    pnpm db:seed
else
    echo "⚠️  Skipping database setup (Docker not available)"
    echo "   Make sure DATABASE_URL in .env points to a valid PostgreSQL instance"
fi

echo ""
echo "✨ Starting all services..."
echo ""
echo "   📡 API:      http://localhost:3001"
echo "   🌐 Frontend: http://localhost:3000"
echo "   🔧 MCP:      http://localhost:3100"
echo ""
echo "   📊 Incident Dashboard: http://localhost:3000/dashboard"
echo ""
echo "Press Ctrl+C to stop all services"
echo ""

pnpm dev
