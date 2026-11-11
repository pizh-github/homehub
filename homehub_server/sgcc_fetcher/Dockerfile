FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    SGCC_STATE_DIR=/data \
    SGCC_FETCHER_HOST=0.0.0.0 \
    SGCC_FETCHER_PORT=8789

WORKDIR /app

COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt

COPY . .

VOLUME ["/data"]
EXPOSE 8789

CMD ["python", "server.py"]
