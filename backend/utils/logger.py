import logging
from logging.handlers import RotatingFileHandler
from threading import RLock

_logger_setup_lock = RLock()


def setup_logger(name, log_file='app.log', level=logging.DEBUG):
    """Own one console/file pair; avoid repeating those records via root."""
    logger = logging.getLogger(name)
    with _logger_setup_lock:
        logger.setLevel(level)
        logger.propagate = False
        if any(getattr(handler, "_pubchat_owned", False) for handler in logger.handlers):
            return logger

        formatter = logging.Formatter('%(asctime)s - %(name)s - %(levelname)s - %(message)s')
        console_handler = logging.StreamHandler()
        file_handler = RotatingFileHandler(log_file, maxBytes=5*1024*1024, backupCount=3)
        for handler in (console_handler, file_handler):
            handler.setFormatter(formatter)
            handler._pubchat_owned = True
            if name.startswith("uvicorn."):
                handler.addFilter(SafeTransportLogFilter())
            logger.addHandler(handler)
    return logger


def safe_exception(logger, message, *args):
    """Report exception type and source location, never exception text/locals."""
    import sys
    import traceback
    exc_type, _, tb = sys.exc_info()
    frames = traceback.extract_tb(tb) if tb is not None else []
    location = " > ".join(f"{frame.name}:{frame.lineno}" for frame in frames[-5:])
    logger.error(message + " [exception=%s location=%s]", *args,
                 exc_type.__name__ if exc_type else "unknown", location)


class SafeTransportLogFilter(logging.Filter):
    """Keep HTTP/WS status and path, omit untrusted query and ASGI exception values."""
    def filter(self, record):
        args = record.args
        if isinstance(args, tuple):
            if record.name == "uvicorn.access" and len(args) == 5:
                record.args = args[:2] + (str(args[2]).partition("?")[0],) + args[3:]
            elif record.name.startswith("uvicorn.error") and "WebSocket %s" in str(record.msg) and len(args) >= 2:
                record.args = (args[0], str(args[1]).partition("?")[0], *args[2:])
        if record.exc_info:
            exc_type = record.exc_info[0]
            if isinstance(record.args, tuple):
                record.msg = str(record.msg) + " [exception=%s]"
                record.args = (*record.args, exc_type.__name__ if exc_type else "unknown")
            else:
                record.msg = "Transport error [exception=%s]"
                record.args = (exc_type.__name__ if exc_type else "unknown",)
            record.exc_info = None
            record.exc_text = None
        return True
