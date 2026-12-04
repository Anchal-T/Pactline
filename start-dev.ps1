#!/usr/bin/env pwsh
# Quick-start script for Pactline development on Windows

$ErrorActionPreference = "Stop"

Write-Host "🚀 Starting Pactline Development Environment" -ForegroundColor Cyan
Write-Host ""

# Check if .env exists
if (-not (Test-Path ".env")) {
    Write-Host "⚠️  No .env file found. Creating from .env.example..." -ForegroundColor Yellow
    Copy-Item ".env.example" ".env"
    Write-Host "✅ Created .env file" -ForegroundColor Green
    Write-Host "⚠️  Please edit .env and add your OPENAI_API_KEY" -ForegroundColor Yellow
    Write-Host ""
    
    $continue = Read-Host "Continue anyway? (y/n)"
    if ($continue -ne "y") {
        Write-Host "Exiting. Please configure .env first." -ForegroundColor Red
        exit 1
    }
}

# Check if pnpm is installed
try {
    $null = Get-Command pnpm -ErrorAction Stop
} catch {
    Write-Host "❌ pnpm not found. Please install it first:" -ForegroundColor Red
    Write-Host "   npm install -g pnpm" -ForegroundColor Yellow
    exit 1
}

# Check if Docker is running
$dockerRunning = $false
try {
    docker info 2>&1 | Out-Null
    $dockerRunning = $true
} catch {
    Write-Host "⚠️  Docker not running. Will skip PostgreSQL container." -ForegroundColor Yellow
}

Write-Host ""
Write-Host "📦 Installing dependencies..." -ForegroundColor Cyan
pnpm install

Write-Host ""
if ($dockerRunning) {
    Write-Host "🐘 Starting PostgreSQL..." -ForegroundColor Cyan
    docker compose -f docker-compose.dev.yml up -d postgres
    
    Write-Host "⏳ Waiting for PostgreSQL to be ready..."
    $maxAttempts = 30
    $attempt = 0
    while ($attempt -lt $maxAttempts) {
        try {
            docker exec pactline-postgres pg_isready -U pactline 2>&1 | Out-Null
            if ($LASTEXITCODE -eq 0) {
                Write-Host "✅ PostgreSQL is ready" -ForegroundColor Green
                break
            }
        } catch {}
        $attempt++
        Start-Sleep -Seconds 1
    }
    
    if ($attempt -eq $maxAttempts) {
        Write-Host "❌ PostgreSQL failed to start" -ForegroundColor Red
        exit 1
    }
    
    Write-Host ""
    Write-Host "🗄️  Running database migrations..." -ForegroundColor Cyan
    $env:DATABASE_URL = "postgresql://pactline:pactline_dev@localhost:5432/pactline?sslmode=disable"
    $env:DATABASE_URL_UNPOOLED = $env:DATABASE_URL
    pnpm --filter @pactline/db db:migrate
    
    Write-Host ""
    Write-Host "🌱 Seeding database..." -ForegroundColor Cyan
    pnpm db:seed
} else {
    Write-Host "⚠️  Skipping database setup (Docker not available)" -ForegroundColor Yellow
    Write-Host "   Make sure DATABASE_URL in .env points to a valid PostgreSQL instance" -ForegroundColor Yellow
}

Write-Host ""
Write-Host "✨ Starting all services..." -ForegroundColor Cyan
Write-Host ""
Write-Host "   📡 API:      http://localhost:3001" -ForegroundColor Green
Write-Host "   🌐 Frontend: http://localhost:3000" -ForegroundColor Green
Write-Host "   🔧 MCP:      http://localhost:3100" -ForegroundColor Green
Write-Host ""
Write-Host "   📊 Incident Dashboard: http://localhost:3000/dashboard" -ForegroundColor Magenta
Write-Host ""
Write-Host "Press Ctrl+C to stop all services" -ForegroundColor Gray
Write-Host ""

pnpm dev
