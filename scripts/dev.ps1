# Development startup script for Pactline
# Starts both API and Frontend servers in parallel

Write-Host ""
Write-Host "=====================================================" -ForegroundColor Cyan
Write-Host "    Pactline Development Environment" -ForegroundColor Cyan
Write-Host "=====================================================" -ForegroundColor Cyan
Write-Host ""

# Check if .env exists
if (-not (Test-Path ".env")) {
    Write-Host "⚠️  No .env file found. Using mock data." -ForegroundColor Yellow
    Write-Host "   To use real database:" -ForegroundColor Yellow
    Write-Host "   1. Copy .env.example to .env" -ForegroundColor Yellow
    Write-Host "   2. Set DATABASE_URL to your Neon connection string" -ForegroundColor Yellow
    Write-Host "   3. Run: pnpm db:seed" -ForegroundColor Yellow
    Write-Host ""
}

Write-Host "🚀 Starting services..." -ForegroundColor Green
Write-Host ""

# Start API server in background
Write-Host "📡 Starting API server on http://localhost:3001" -ForegroundColor Cyan
$apiJob = Start-Job -ScriptBlock {
    Set-Location $using:PWD
    Set-Location "apps/api"
    pnpm dev
}

# Wait a moment for API to start
Start-Sleep -Seconds 3

# Start Frontend in background
Write-Host "🎨 Starting Frontend on http://localhost:3000" -ForegroundColor Cyan
$frontendJob = Start-Job -ScriptBlock {
    Set-Location $using:PWD
    Set-Location "apps/frontend"
    pnpm dev
}

Write-Host ""
Write-Host "=====================================================" -ForegroundColor Green
Write-Host "    Services Started!" -ForegroundColor Green
Write-Host "=====================================================" -ForegroundColor Green
Write-Host ""
Write-Host "📍 Frontend:  http://localhost:3000" -ForegroundColor White
Write-Host "📍 API:       http://localhost:3001" -ForegroundColor White
Write-Host "📍 Dashboard: http://localhost:3000/dashboard" -ForegroundColor White
Write-Host ""
Write-Host "Press Ctrl+C to stop all services" -ForegroundColor Yellow
Write-Host ""

# Wait for Ctrl+C
try {
    while ($true) {
        Start-Sleep -Seconds 1
        
        # Check if jobs are still running
        if ($apiJob.State -ne "Running") {
            Write-Host "❌ API server stopped unexpectedly" -ForegroundColor Red
            Receive-Job -Job $apiJob
            break
        }
        if ($frontendJob.State -ne "Running") {
            Write-Host "❌ Frontend stopped unexpectedly" -ForegroundColor Red
            Receive-Job -Job $frontendJob
            break
        }
    }
} finally {
    Write-Host ""
    Write-Host "🛑 Stopping services..." -ForegroundColor Yellow
    Stop-Job -Job $apiJob, $frontendJob
    Remove-Job -Job $apiJob, $frontendJob
    Write-Host "✅ All services stopped" -ForegroundColor Green
}
