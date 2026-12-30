FROM python:3.11-slim

# Set working directory
WORKDIR /app

# Minimal OS dependencies only (no Chromium/Tesseract — all scraping runs in GitHub Actions)
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    tzdata \
    && rm -rf /var/lib/apt/lists/*

# Install lightweight server-only Python dependencies
COPY requirements-server.txt .
RUN pip install --no-cache-dir -r requirements-server.txt

# Copy application files
COPY app.py .
COPY scripts/ scripts/
COPY static/ static/
COPY config/ config/

# Expose server port
EXPOSE 8080

# Environment defaults
ENV PORT=8080
ENV PYTHONUNBUFFERED=1
ENV DATA_DIR=/data
ENV TZ=Asia/Kolkata

RUN mkdir -p /data

# Run FastAPI with fast httptools parser and minimal access-log overhead
CMD ["uvicorn", "app:app", "--host", "0.0.0.0", "--port", "8080", "--http", "httptools", "--no-access-log"]
