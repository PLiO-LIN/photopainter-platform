package com.photopainter.console;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.database.Cursor;
import android.database.MatrixCursor;
import android.net.Uri;
import android.os.ParcelFileDescriptor;
import android.provider.MediaStore;

import java.io.File;
import java.io.FileNotFoundException;
import java.io.IOException;

/**
 * Read-only content provider that exposes exactly one thing: an update APK that
 * this app downloaded into its private cache. The system package installer is
 * granted a one-shot read URI through Intent.FLAG_GRANT_READ_URI_PERMISSION.
 *
 * The provider is not exported and only serves regular files whose names match
 * update-&lt;versionCode&gt;.apk directly inside cache/updates.
 */
public class UpdateApkProvider extends ContentProvider {
    static final String AUTHORITY_SUFFIX = ".updates";
    static final String UPDATE_DIR = "updates";
    private static final String MIME_APK = "application/vnd.android.package-archive";

    @Override
    public boolean onCreate() {
        return true;
    }

    @Override
    public Cursor query(Uri uri, String[] projection, String selection, String[] selectionArgs, String sortOrder) {
        File file = resolveFile(uri);
        if (file == null) {
            return null;
        }
        String[] columns = projection != null && projection.length > 0
                ? projection
                : new String[]{MediaStore.MediaColumns.DISPLAY_NAME, MediaStore.MediaColumns.SIZE};
        MatrixCursor cursor = new MatrixCursor(columns, 1);
        Object[] row = new Object[columns.length];
        for (int i = 0; i < columns.length; i++) {
            String column = columns[i];
            if (MediaStore.MediaColumns.DISPLAY_NAME.equals(column)) {
                row[i] = file.getName();
            } else if (MediaStore.MediaColumns.SIZE.equals(column)) {
                row[i] = file.length();
            } else {
                row[i] = null;
            }
        }
        cursor.addRow(row);
        return cursor;
    }

    @Override
    public String getType(Uri uri) {
        return resolveFile(uri) == null ? null : MIME_APK;
    }

    @Override
    public ParcelFileDescriptor openFile(Uri uri, String mode) throws FileNotFoundException {
        File file = resolveFile(uri);
        if (file == null) {
            throw new FileNotFoundException("Update APK not found");
        }
        if (mode != null && mode.contains("w")) {
            throw new SecurityException("Update APK provider is read-only");
        }
        return ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY);
    }

    @Override
    public Uri insert(Uri uri, ContentValues values) {
        throw new UnsupportedOperationException("read-only");
    }

    @Override
    public int delete(Uri uri, String selection, String[] selectionArgs) {
        throw new UnsupportedOperationException("read-only");
    }

    @Override
    public int update(Uri uri, ContentValues values, String selection, String[] selectionArgs) {
        throw new UnsupportedOperationException("read-only");
    }

    private File resolveFile(Uri uri) {
        if (uri == null || getContext() == null) {
            return null;
        }
        String name = uri.getLastPathSegment();
        if (name == null || !name.matches("update-[0-9]+\\.apk")) {
            return null;
        }
        File dir = new File(getContext().getCacheDir(), UPDATE_DIR);
        File file = new File(dir, name);
        try {
            String dirPath = dir.getCanonicalPath() + File.separator;
            if (!file.getCanonicalPath().startsWith(dirPath) || !file.isFile()) {
                return null;
            }
        } catch (IOException e) {
            return null;
        }
        return file;
    }
}
